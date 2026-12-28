"""Controlled Arm B (PyTorch) and Arm C (ONNX Runtime) embedding server with separate token-budgeted interactive/background queues (Slice 4.2, H04, H05, H07, H17, H19)."""

import argparse
import asyncio
import hmac
import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from embedding_constants import (
    E5_MODEL,
    E5_REVISION,
    EMBEDDING_DIM,
    EMBEDDING_SPACE,
    MAX_INPUT_TOKENS,
    ROUND_DECIMALS,
)
from export_e5_onnx import verify_bundle
from vercel_oidc_auth import (
    OidcAuthError,
    VercelOidcVerifier,
    extract_caller_oidc_token,
    parse_vercel_oidc_config,
)

MAX_QUERY_BODY_BYTES = 16_384
MAX_PASSAGES_BODY_BYTES = 262_144
MAX_QUESTION_CHARS = 2_000
MAX_PASSAGES_PER_BATCH = 32
MAX_PASSAGE_CHARS = 4_000

DEFAULT_INTERACTIVE_MAX_TOKENS = 4_096
DEFAULT_BACKGROUND_MAX_TOKENS = 16_384
DEFAULT_INTERACTIVE_QUEUE_WAIT_S = 0.35
DEFAULT_INTERACTIVE_TOTAL_TIMEOUT_S = 2.0
DEFAULT_BACKGROUND_WAIT_S = 10.0


def _approx_tokens(text: str) -> int:
    # Fast upper-bound token estimate for admission control before exact tokenization.
    return max(1, min(MAX_INPUT_TOKENS, (len(text) + 2) // 3))


class PyTorchBackend:
    name = "python-pytorch"

    def __init__(self, threads: int = 2):
        import torch
        from index_pdf import embed_text, load_embedding_model

        self._embed_text = embed_text
        torch.set_num_threads(threads)
        self.model = load_embedding_model()
        self._embed_text(self.model, ["GetStudy"], "query: ")

    def _detect_truncation(self, prefixed_text: str) -> bool:
        tokenizer = getattr(self.model, "tokenizer", None)
        if callable(tokenizer):
            try:
                encoded = tokenizer(prefixed_text, add_special_tokens=True, truncation=False)
                input_ids = (
                    encoded.get("input_ids") if isinstance(encoded, dict) else getattr(encoded, "input_ids", None)
                )
                if isinstance(input_ids, list):
                    return len(input_ids) > MAX_INPUT_TOKENS
            except Exception:
                return False
        return False

    def encode_queries(self, texts: list[str]) -> tuple[list[list[float]], list[bool]]:
        truncated = [self._detect_truncation("query: " + t) for t in texts]
        vectors = self._embed_text(self.model, texts, "query: ")
        return vectors, truncated

    def encode_passages(self, texts: list[str]) -> tuple[list[list[float]], list[bool]]:
        truncated = [self._detect_truncation("passage: " + t) for t in texts]
        vectors = self._embed_text(self.model, texts, "passage: ")
        return vectors, truncated


class OnnxBackend:
    name = "python-onnx"

    def __init__(self, bundle_dir: Path, threads: int = 2):
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        self._np = np
        verify_bundle(bundle_dir, check_ort_dylib=True)
        self.tokenizer = Tokenizer.from_file(str(bundle_dir / "tokenizer.json"))
        self.tokenizer.no_padding()
        self.tokenizer.no_truncation()

        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = threads
        sess_opts.inter_op_num_threads = 1
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(bundle_dir / "model.onnx"),
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        self.pad_token_id = 1  # XLM-RoBERTa / multilingual-e5-small <pad> token id
        self._encode(["query: GetStudy"])

    def _encode(self, prefixed_texts: list[str]) -> tuple[list[list[float]], list[bool]]:
        encodings = self.tokenizer.encode_batch(prefixed_texts, add_special_tokens=True)
        truncated: list[bool] = []
        clipped_ids: list[list[int]] = []
        clipped_masks: list[list[int]] = []
        max_len = 0

        for enc in encodings:
            ids = enc.ids
            is_trunc = len(ids) > MAX_INPUT_TOKENS
            truncated.append(is_trunc)
            if is_trunc:
                # Preserve trailing </s> token (token id 2 in XLM-R) identically to transformers truncation.
                eos_id = ids[-1]
                ids = ids[: MAX_INPUT_TOKENS - 1] + [eos_id]
            mask = [1] * len(ids)
            clipped_ids.append(ids)
            clipped_masks.append(mask)
            if len(ids) > max_len:
                max_len = len(ids)

        np = self._np
        batch_size = len(clipped_ids)
        input_ids = np.full((batch_size, max_len), self.pad_token_id, dtype=np.int64)
        attention_mask = np.zeros((batch_size, max_len), dtype=np.int64)
        for i, (ids, mask) in enumerate(zip(clipped_ids, clipped_masks)):
            n = len(ids)
            input_ids[i, :n] = ids
            attention_mask[i, :n] = mask

        last_hidden = self.session.run(
            ["last_hidden_state"],
            {"input_ids": input_ids, "attention_mask": attention_mask},
        )[0]

        mask_expanded = attention_mask[:, :, None].astype(np.float32)
        summed = (last_hidden * mask_expanded).sum(axis=1)
        counts = np.clip(mask_expanded.sum(axis=1), a_min=1e-9, a_max=None)
        pooled = summed / counts
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        norms = np.clip(norms, a_min=1e-12, a_max=None)
        normalized = pooled / norms
        rounded = np.round(normalized.astype(np.float32), ROUND_DECIMALS)
        return rounded.tolist(), truncated

    def encode_queries(self, texts: list[str]) -> tuple[list[list[float]], list[bool]]:
        return self._encode(["query: " + t for t in texts])

    def encode_passages(self, texts: list[str]) -> tuple[list[list[float]], list[bool]]:
        return self._encode(["passage: " + t for t in texts])


@dataclass
class ScheduledWork:
    kind: Literal["query", "passages"]
    texts: list[str]
    token_cost: int
    deadline_monotonic: float
    future: asyncio.Future
    progress_vectors: list[list[float]] | None = None
    progress_truncated: list[bool] | None = None
    next_index: int = 0


BG_MICRO_BATCH_SIZE = 1


class DualQueueScheduler:
    """Separate bounded token-budgeted queues for interactive queries vs background passages (H07).

    Interactive work has strict priority with anti-starvation (at most 4 consecutive interactive
    jobs before serving 1 queued background batch so background indexing always progresses).
    """

    def __init__(
        self,
        backend,
        *,
        max_interactive_tokens: int = DEFAULT_INTERACTIVE_MAX_TOKENS,
        max_background_tokens: int = DEFAULT_BACKGROUND_MAX_TOKENS,
    ):
        self.backend = backend
        self.max_interactive_tokens = max_interactive_tokens
        self.max_background_tokens = max_background_tokens
        self._interactive: list[ScheduledWork] = []
        self._background: list[ScheduledWork] = []
        self._interactive_tokens = 0
        self._background_tokens = 0
        self._event = asyncio.Event()
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="embed-infer")
        self._worker_task: asyncio.Task | None = None
        self._consecutive_interactive = 0

    def start(self):
        if self._worker_task is None:
            self._worker_task = asyncio.create_task(self._run_loop())

    async def stop(self):
        if self._worker_task is not None:
            self._worker_task.cancel()
            try:
                await self._worker_task
            except asyncio.CancelledError:
                pass
            self._worker_task = None
        self._executor.shutdown(wait=False, cancel_futures=True)

    async def submit(
        self,
        kind: Literal["query", "passages"],
        texts: list[str],
        queue_wait_s: float,
        total_timeout_s: float,
    ) -> tuple[list[list[float]], list[bool]]:
        token_cost = sum(_approx_tokens(t) for t in texts)
        if kind == "query":
            if self._interactive_tokens + token_cost > self.max_interactive_tokens:
                raise OverflowError("interactive_queue_full")
        else:
            if self._background_tokens + token_cost > self.max_background_tokens:
                raise OverflowError("background_queue_full")

        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        deadline = time.monotonic() + max(0.05, queue_wait_s)
        item = ScheduledWork(kind=kind, texts=texts, token_cost=token_cost, deadline_monotonic=deadline, future=fut)

        if kind == "query":
            self._interactive.append(item)
            self._interactive_tokens += token_cost
        else:
            self._background.append(item)
            self._background_tokens += token_cost
        self._event.set()

        try:
            return await asyncio.wait_for(asyncio.shield(fut), timeout=max(0.05, total_timeout_s))
        except asyncio.TimeoutError:
            if not fut.done():
                fut.cancel()
            raise TimeoutError("queue_deadline_exceeded")

    def _pop_next(self) -> ScheduledWork | None:
        now = time.monotonic()
        # Drop already-expired/cancelled entries before picking work and fail expired waiters explicitly.
        while self._interactive and (self._interactive[0].future.done() or now >= self._interactive[0].deadline_monotonic):
            dropped = self._interactive.pop(0)
            self._interactive_tokens = max(0, self._interactive_tokens - dropped.token_cost)
            if not dropped.future.done():
                dropped.future.set_exception(TimeoutError("queue_wait_exceeded"))
        while self._background and (self._background[0].future.done() or now >= self._background[0].deadline_monotonic):
            dropped = self._background.pop(0)
            self._background_tokens = max(0, self._background_tokens - dropped.token_cost)
            if not dropped.future.done():
                dropped.future.set_exception(TimeoutError("queue_wait_exceeded"))

        if self._interactive and (not self._background or self._consecutive_interactive < 4):
            item = self._interactive.pop(0)
            self._interactive_tokens = max(0, self._interactive_tokens - item.token_cost)
            self._consecutive_interactive += 1
            return item
        if self._background:
            item = self._background.pop(0)
            self._background_tokens = max(0, self._background_tokens - item.token_cost)
            self._consecutive_interactive = 0
            return item
        if self._interactive:
            item = self._interactive.pop(0)
            self._interactive_tokens = max(0, self._interactive_tokens - item.token_cost)
            self._consecutive_interactive += 1
            return item
        return None

    async def _run_loop(self):
        loop = asyncio.get_running_loop()
        while True:
            item = self._pop_next()
            if item is None:
                self._event.clear()
                await self._event.wait()
                continue
            try:
                if item.kind == "query":
                    result = await loop.run_in_executor(self._executor, self.backend.encode_queries, item.texts)
                    if not item.future.done():
                        item.future.set_result(result)
                else:
                    # Micro-chunk background passages so interactive queries preempt between passages (H07: zero HOL starvation).
                    if item.progress_vectors is None:
                        item.progress_vectors = []
                        item.progress_truncated = []
                    end_idx = min(len(item.texts), item.next_index + BG_MICRO_BATCH_SIZE)
                    chunk = item.texts[item.next_index : end_idx]
                    vecs, truncs = await loop.run_in_executor(self._executor, self.backend.encode_passages, chunk)
                    item.progress_vectors.extend(vecs)
                    item.progress_truncated.extend(truncs)
                    item.next_index = end_idx
                    if item.next_index >= len(item.texts):
                        if not item.future.done():
                            item.future.set_result((item.progress_vectors, item.progress_truncated))
                    elif not item.future.done() and time.monotonic() < item.deadline_monotonic:
                        # Re-queue remainder at front of background queue so it resumes immediately after interactive work.
                        rem_cost = sum(_approx_tokens(t) for t in item.texts[item.next_index :])
                        item.token_cost = rem_cost
                        self._background.insert(0, item)
                        self._background_tokens += rem_cost
                    elif not item.future.done():
                        item.future.set_exception(TimeoutError("queue_wait_exceeded"))
            except Exception as exc:
                if not item.future.done():
                    item.future.set_exception(exc)


def create_app(
    backend,
    token: str,
    *,
    oidc_verifier: VercelOidcVerifier | None = None,
    interactive_queue_wait_s: float = DEFAULT_INTERACTIVE_QUEUE_WAIT_S,
    interactive_total_timeout_s: float = DEFAULT_INTERACTIVE_TOTAL_TIMEOUT_S,
    background_wait_s: float = DEFAULT_BACKGROUND_WAIT_S,
) -> FastAPI:
    expected_auth = ("Bearer " + token).encode()
    scheduler = DualQueueScheduler(backend)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.on_event("startup")
    async def _startup():
        scheduler.start()

    @app.on_event("shutdown")
    async def _shutdown():
        await scheduler.stop()

    def _reply(status: int, payload: dict) -> JSONResponse:
        return JSONResponse(status_code=status, content=payload, headers={"Cache-Control": "no-store"})

    async def _check_auth_and_headers(request: Request, max_bytes: int) -> JSONResponse | None:
        auth = request.headers.get("authorization", "").encode()
        if not hmac.compare_digest(auth, expected_auth):
            return _reply(401, {"error": "unauthorized"})
        if oidc_verifier is not None:
            # Strictly read caller OIDC header (x-getstudy-caller-oidc-token or
            # x-vercel-trusted-oidc-idp-token) — NEVER ambient x-vercel-oidc-token.
            try:
                raw_oidc = extract_caller_oidc_token(request.headers)
                await asyncio.to_thread(oidc_verifier.verify, raw_oidc)
            except OidcAuthError:
                return _reply(401, {"error": "unauthorized"})
        ctype = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json" or request.headers.get("transfer-encoding"):
            return _reply(415, {"error": "invalid_content_type"})
        size_raw = request.headers.get("content-length", "")
        if not size_raw.isascii() or not size_raw.isdecimal() or not 1 <= int(size_raw) <= max_bytes:
            return _reply(413, {"error": "invalid_size"})
        return None

    def _effective_timeout(request: Request, default_s: float) -> float:
        raw = request.headers.get("x-request-deadline-ms")
        if raw and raw.isascii() and raw.isdecimal():
            ms = int(raw)
            if 50 <= ms <= 30_000:
                return min(default_s, ms / 1000.0)
        return default_s

    @app.get("/healthz")
    async def healthz():
        if oidc_verifier is not None:
            return _reply(200, {"ok": True})
        return _reply(
            200,
            {
                "ok": True,
                "backend": backend.name,
                "model": E5_MODEL,
                "revision": E5_REVISION,
                "space": EMBEDDING_SPACE,
            },
        )

    @app.post("/embed")
    async def embed_query(request: Request):
        err = await _check_auth_and_headers(request, MAX_QUERY_BODY_BYTES)
        if err is not None:
            return err
        body = await request.body()
        if len(body) > MAX_QUERY_BODY_BYTES:
            return _reply(413, {"error": "invalid_size"})
        try:
            payload = json.loads(body)
            question = payload.get("question") if isinstance(payload, dict) else None
        except Exception:
            question = None
        if not isinstance(question, str):
            return _reply(400, {"error": "invalid_question"})
        trimmed = question.strip()
        if not 1 <= len(trimmed) <= MAX_QUESTION_CHARS:
            return _reply(400, {"error": "invalid_question"})

        try:
            q_wait = _effective_timeout(request, interactive_queue_wait_s)
            t_wait = _effective_timeout(request, interactive_total_timeout_s)
            vectors, truncated_list = await scheduler.submit("query", [trimmed], q_wait, t_wait)
            vector = vectors[0]
            truncated = bool(truncated_list[0])
            if len(vector) != EMBEDDING_DIM or not all(math.isfinite(v) for v in vector):
                return _reply(503, {"error": "embedding_unavailable"})
        except (OverflowError, TimeoutError):
            return _reply(503, {"error": "busy"})
        except Exception:
            return _reply(503, {"error": "embedding_unavailable"})

        return _reply(
            200,
            {
                "model": E5_MODEL,
                "revision": E5_REVISION,
                "space": EMBEDDING_SPACE,
                "embedding": vector,
                "truncated": truncated,
            },
        )

    @app.post("/embed-passages")
    async def embed_passages(request: Request):
        err = await _check_auth_and_headers(request, MAX_PASSAGES_BODY_BYTES)
        if err is not None:
            return err
        body = await request.body()
        if len(body) > MAX_PASSAGES_BODY_BYTES:
            return _reply(413, {"error": "invalid_size"})
        try:
            payload = json.loads(body)
            passages = payload.get("passages") if isinstance(payload, dict) else None
        except Exception:
            passages = None
        if not isinstance(passages, list) or not 1 <= len(passages) <= MAX_PASSAGES_PER_BATCH:
            return _reply(400, {"error": "invalid_passages"})
        cleaned: list[str] = []
        for item in passages:
            if not isinstance(item, str):
                return _reply(400, {"error": "invalid_passages"})
            trimmed = item.strip()
            if not 1 <= len(trimmed) <= MAX_PASSAGE_CHARS:
                return _reply(400, {"error": "invalid_passages"})
            cleaned.append(trimmed)

        try:
            bg_wait = _effective_timeout(request, background_wait_s)
            vectors, truncated_list = await scheduler.submit("passages", cleaned, bg_wait, bg_wait)
            for vec in vectors:
                if len(vec) != EMBEDDING_DIM or not all(math.isfinite(v) for v in vec):
                    return _reply(503, {"error": "embedding_unavailable"})
        except (OverflowError, TimeoutError):
            return _reply(503, {"error": "busy"})
        except Exception:
            return _reply(503, {"error": "embedding_unavailable"})

        return _reply(
            200,
            {
                "model": E5_MODEL,
                "revision": E5_REVISION,
                "space": EMBEDDING_SPACE,
                "embeddings": vectors,
                "truncated": [bool(t) for t in truncated_list],
            },
        )

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=["pytorch", "onnx"], required=True)
    parser.add_argument("--onnx-dir", type=Path, default=None)
    default_port = int(os.environ.get("PORT") or "8091")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=default_port)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args()

    token = os.environ.get("GETSTUDY_EMBEDDINGS_TOKEN", "")
    if len(token) < 24 or not token.isascii() or not token.isprintable() or token != token.strip():
        parser.error("Set GETSTUDY_EMBEDDINGS_TOKEN to a random token of at least 24 ASCII characters.")

    oidc_config = parse_vercel_oidc_config(os.environ)
    oidc_verifier = VercelOidcVerifier(oidc_config) if oidc_config is not None else None

    if args.backend == "onnx":
        if not args.onnx_dir:
            parser.error("--onnx-dir is required for --backend onnx")
        backend = OnnxBackend(args.onnx_dir, threads=args.threads)
    else:
        backend = PyTorchBackend(threads=args.threads)

    app = create_app(backend, token, oidc_verifier=oidc_verifier)
    print(f"GetStudy E5 ({backend.name}) is ready on {args.host}:{args.port}.", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
