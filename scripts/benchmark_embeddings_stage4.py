"""Controlled 4-step compute experiment (A -> B -> C -> D) & independent 2x2 vector compatibility matrix (Slice 4.2, H15, H19, S01, S10, S11)."""

import argparse
import asyncio
import json
import math
import os
import secrets
import subprocess
import sys
import time
from pathlib import Path

import aiohttp
import numpy as np
import psutil

ROOT = Path(__file__).resolve().parent.parent
HOLDOUT_PATH = ROOT / "scripts" / "eval" / "multilingual-e5-holdout.json"


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, math.ceil((p / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 2)


def summarize(values: list[float]) -> dict:
    if not values:
        return {"count": 0, "mean_ms": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "p99_ms": 0.0, "max_ms": 0.0}
    return {
        "count": len(values),
        "mean_ms": round(sum(values) / len(values), 2),
        "p50_ms": percentile(values, 50),
        "p95_ms": percentile(values, 95),
        "p99_ms": percentile(values, 99),
        "max_ms": round(max(values), 2),
    }


def rss_mb(proc: psutil.Process) -> float:
    try:
        total = proc.memory_info().rss
        for child in proc.children(recursive=True):
            try:
                total += child.memory_info().rss
            except psutil.Error:
                pass
        return round(total / (1024 * 1024), 2)
    except psutil.Error:
        return 0.0


def cpu_seconds(proc: psutil.Process) -> float:
    try:
        t = proc.cpu_times()
        total = t.user + t.system
        for child in proc.children(recursive=True):
            try:
                ct = child.cpu_times()
                total += ct.user + ct.system
            except psutil.Error:
                pass
        return total
    except psutil.Error:
        return 0.0


def evaluate_retrieval_pair(
    queries: list[dict],
    passages: list[dict],
    q_vecs: np.ndarray,
    p_vecs: np.ndarray,
) -> dict:
    passage_ids = [p["id"] for p in passages]
    id_to_idx = {pid: i for i, pid in enumerate(passage_ids)}
    sims = q_vecs @ p_vecs.T

    hits_at_1 = 0
    hits_at_3 = 0
    mrr_sum = 0.0
    wrong_page_count = 0
    hard_neg_margins: list[float] = []

    for qi, q in enumerate(queries):
        scores = sims[qi]
        ranked = np.argsort(-scores)
        expected_idx = id_to_idx[q["expected_id"]]
        rank = int(np.where(ranked == expected_idx)[0][0]) + 1
        if rank == 1:
            hits_at_1 += 1
        else:
            wrong_page_count += 1
        if rank <= 3:
            hits_at_3 += 1
        if rank <= 5:
            mrr_sum += 1.0 / rank

        expected_score = float(scores[expected_idx])
        neg_scores = [float(scores[id_to_idx[nid]]) for nid in q.get("hard_negative_ids", []) if nid in id_to_idx]
        if neg_scores:
            hard_neg_margins.append(expected_score - max(neg_scores))

    n = len(queries)
    return {
        "queries": n,
        "recall_at_1": round(hits_at_1 / n, 4),
        "recall_at_3": round(hits_at_3 / n, 4),
        "mrr_at_5": round(mrr_sum / n, 4),
        "wrong_page_rate": round(wrong_page_count / n, 4),
        "min_hard_neg_margin": round(min(hard_neg_margins), 5) if hard_neg_margins else 0.0,
        "mean_hard_neg_margin": round(sum(hard_neg_margins) / len(hard_neg_margins), 5) if hard_neg_margins else 0.0,
    }


def evaluate_vector_parity(base_vecs: np.ndarray, cand_vecs: np.ndarray) -> dict:
    cosines = np.sum(base_vecs * cand_vecs, axis=1) / (
        np.clip(np.linalg.norm(base_vecs, axis=1), 1e-12, None)
        * np.clip(np.linalg.norm(cand_vecs, axis=1), 1e-12, None)
    )
    abs_diff = np.abs(base_vecs - cand_vecs)
    return {
        "min_cosine": round(float(np.min(cosines)), 7),
        "mean_cosine": round(float(np.mean(cosines)), 7),
        "max_abs_diff": round(float(np.max(abs_diff)), 7),
    }


async def post_json(session: aiohttp.ClientSession, url: str, token: str, payload: dict, timeout_s: float = 15.0):
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Content-Length": str(len(body)),
    }
    t0 = time.perf_counter()
    async with session.post(url, data=body, headers=headers, timeout=aiohttp.ClientTimeout(total=timeout_s)) as resp:
        raw = await resp.read()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        data = json.loads(raw) if raw else {}
        return resp.status, data, elapsed_ms


async def wait_ready(url: str, token: str, has_healthz: bool, proc: subprocess.Popen, timeout_s: float = 120.0) -> float:
    t0 = time.perf_counter()
    async with aiohttp.ClientSession() as session:
        while time.perf_counter() - t0 < timeout_s:
            if proc.poll() is not None:
                raise RuntimeError(f"Server exited prematurely with code {proc.returncode}")
            try:
                if has_healthz:
                    async with session.get(f"{url}/healthz", timeout=aiohttp.ClientTimeout(total=1.0)) as r:
                        if r.status == 200:
                            status, _, _ = await post_json(session, f"{url}/embed", token, {"question": "warmup"}, 5.0)
                            if status == 200:
                                return round((time.perf_counter() - t0) * 1000.0, 2)
                else:
                    status, _, _ = await post_json(session, f"{url}/embed", token, {"question": "warmup"}, 5.0)
                    if status == 200:
                        return round((time.perf_counter() - t0) * 1000.0, 2)
            except Exception:
                await asyncio.sleep(0.1)
    raise TimeoutError(f"Server at {url} did not become ready within {timeout_s}s")


async def benchmark_arm(
    arm_id: str,
    label: str,
    cmd: list[str],
    env: dict[str, str],
    port: int,
    token: str,
    holdout: dict,
    *,
    has_healthz: bool,
    has_passages_endpoint: bool,
) -> tuple[dict, np.ndarray, list[bool], np.ndarray | None]:
    url = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    ps_proc = psutil.Process(proc.pid)
    peak_rss = 0.0

    def sample_rss():
        nonlocal peak_rss
        cur = rss_mb(ps_proc)
        if cur > peak_rss:
            peak_rss = cur
        return cur

    try:
        cold_start_ms = await wait_ready(url, token, has_healthz, proc)
        steady_rss_idle = sample_rss()

        queries = holdout["queries"]
        passages = holdout["passages"]

        connector = aiohttp.TCPConnector(limit=32, force_close=(not has_healthz))
        async with aiohttp.ClientSession(connector=connector) as session:
            # 1. Warmup + sequential holdout queries (collect exact vectors & truncation flags)
            for _ in range(3):
                await post_json(session, f"{url}/embed", token, {"question": queries[0]["text"]})

            cpu_before = cpu_seconds(ps_proc)
            seq_latencies: list[float] = []
            q_vecs: list[list[float]] = []
            q_trunc: list[bool] = []
            for q in queries:
                st, data, dur = await post_json(session, f"{url}/embed", token, {"question": q["text"]})
                if st != 200:
                    raise RuntimeError(f"{arm_id} sequential /embed returned {st}: {data}")
                seq_latencies.append(dur)
                q_vecs.append(data["embedding"])
                q_trunc.append(bool(data.get("truncated", False)))
                sample_rss()
            cpu_after = cpu_seconds(ps_proc)
            cpu_s_per_query = round(max(0.0, cpu_after - cpu_before) / len(queries), 5)

            # 2. Interactive concurrency bursts: c=4 (6 rounds = 24 reqs) and c=8 overload (4 rounds = 32 reqs)
            async def run_burst(concurrency: int, rounds: int):
                ok_durs: list[float] = []
                busy_count = 0
                err_count = 0
                for r in range(rounds):
                    batch_qs = [queries[(r * concurrency + i) % (len(queries) - 1)]["text"] for i in range(concurrency)]
                    tasks = [post_json(session, f"{url}/embed", token, {"question": text}, 5.0) for text in batch_qs]
                    results = await asyncio.gather(*tasks, return_exceptions=True)
                    sample_rss()
                    for res in results:
                        if isinstance(res, Exception):
                            err_count += 1
                        else:
                            st, _, dur = res
                            if st == 200:
                                ok_durs.append(dur)
                            elif st == 503:
                                busy_count += 1
                            else:
                                err_count += 1
                total = concurrency * rounds
                return {
                    "total": total,
                    "ok": len(ok_durs),
                    "busy_503": busy_count,
                    "errors": err_count,
                    "latency": summarize(ok_durs),
                }

            burst_c4 = await run_burst(4, 6)
            burst_c8 = await run_burst(8, 4)

            # 3. Passage embeddings + throughput + mixed interactive/background contention (H07)
            p_vecs_arr: np.ndarray | None = None
            bg_passages_per_sec: float | None = None
            mixed_contention: dict | None = None

            if has_passages_endpoint:
                # Collect exact holdout passage vectors in batches of 10
                all_p_vecs: list[list[float]] = []
                for start in range(0, len(passages), 10):
                    chunk = [p["text"] for p in passages[start : start + 10]]
                    st, data, _ = await post_json(session, f"{url}/embed-passages", token, {"passages": chunk}, 30.0)
                    if st != 200:
                        raise RuntimeError(f"{arm_id} /embed-passages returned {st}: {data}")
                    all_p_vecs.extend(data["embeddings"])
                    sample_rss()
                p_vecs_arr = np.asarray(all_p_vecs, dtype=np.float64)

                # Background throughput: 4 batches x 16 passages = 64 passages
                batch16 = [passages[i % len(passages)]["text"] for i in range(16)]
                t_bg0 = time.perf_counter()
                for _ in range(4):
                    st, _, _ = await post_json(session, f"{url}/embed-passages", token, {"passages": batch16}, 30.0)
                    if st != 200:
                        raise RuntimeError(f"{arm_id} bg throughput returned {st}")
                    sample_rss()
                bg_wall = time.perf_counter() - t_bg0
                bg_passages_per_sec = round(64.0 / max(1e-6, bg_wall), 2)

                # Mixed contention (H07): fire continuous 8-passage background batches while issuing 12 interactive queries
                stop_bg = False
                bg_done = 0
                bg_503 = 0

                async def bg_flooder():
                    nonlocal bg_done, bg_503
                    batch8 = [passages[i % len(passages)]["text"] for i in range(8)]
                    while not stop_bg:
                        try:
                            st, _, _ = await post_json(session, f"{url}/embed-passages", token, {"passages": batch8}, 15.0)
                            if st == 200:
                                bg_done += 1
                            elif st == 503:
                                bg_503 += 1
                        except Exception:
                            break

                bg_task = asyncio.create_task(bg_flooder())
                await asyncio.sleep(0.05)
                mixed_ok: list[float] = []
                mixed_503 = 0
                for i in range(12):
                    st, _, dur = await post_json(
                        session,
                        f"{url}/embed",
                        token,
                        {"question": queries[i % (len(queries) - 1)]["text"]},
                        5.0,
                    )
                    if st == 200:
                        mixed_ok.append(dur)
                    elif st == 503:
                        mixed_503 += 1
                    sample_rss()
                stop_bg = True
                try:
                    await asyncio.wait_for(bg_task, timeout=10.0)
                except asyncio.TimeoutError:
                    bg_task.cancel()

                mixed_contention = {
                    "interactive_ok": len(mixed_ok),
                    "interactive_503": mixed_503,
                    "interactive_latency": summarize(mixed_ok),
                    "background_batches_completed": bg_done,
                    "background_503": bg_503,
                }

        steady_rss_post = sample_rss()
        metrics = {
            "arm": arm_id,
            "label": label,
            "cold_start_ms": cold_start_ms,
            "rss_idle_mb": steady_rss_idle,
            "rss_peak_mb": peak_rss,
            "rss_post_mb": steady_rss_post,
            "cpu_seconds_per_query": cpu_s_per_query,
            "interactive_seq": summarize(seq_latencies),
            "interactive_c4": burst_c4,
            "interactive_c8": burst_c8,
            "background_passages_per_sec": bg_passages_per_sec,
            "mixed_contention": mixed_contention,
            "truncation_witness_detected": bool(q_trunc[-1]),
        }
        return metrics, np.asarray(q_vecs, dtype=np.float64), q_trunc, p_vecs_arr
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


async def run_all(args) -> dict:
    holdout = json.loads(HOLDOUT_PATH.read_text(encoding="utf-8"))
    manifest = json.loads((args.onnx_dir / "onnx-export-manifest.json").read_text(encoding="utf-8"))
    ort_dylib = Path(manifest["toolchain"]["onnxruntime_shared_library"]["path"])

    token = secrets.token_hex(24)
    base_env = {**os.environ, "GETSTUDY_EMBEDDINGS_TOKEN": token}

    # Arm A: Existing serve_embeddings.py (Python / PyTorch / single semaphore)
    arm_a_metrics, arm_a_q, arm_a_trunc, _ = await benchmark_arm(
        "A",
        "Python / PyTorch baseline (serve_embeddings.py)",
        [args.python_bin, "-B", str(ROOT / "scripts" / "serve_embeddings.py"), "--host", "127.0.0.1", "--port", str(args.base_port)],
        base_env,
        args.base_port,
        token,
        holdout,
        has_healthz=False,
        has_passages_endpoint=False,
    )

    # Arm B: Python / PyTorch + dual token-budgeted queues (isolates scheduling)
    arm_b_metrics, arm_b_q, arm_b_trunc, arm_b_p = await benchmark_arm(
        "B",
        "Python / PyTorch + dual queues (embedding_server_v2.py --backend pytorch)",
        [
            args.python_bin,
            "-B",
            str(ROOT / "scripts" / "embedding_server_v2.py"),
            "--backend",
            "pytorch",
            "--host",
            "127.0.0.1",
            "--port",
            str(args.base_port + 1),
            "--threads",
            "2",
        ],
        base_env,
        args.base_port + 1,
        token,
        holdout,
        has_healthz=True,
        has_passages_endpoint=True,
    )

    # Arm C: Python / ONNX Runtime + identical dual queues (isolates runtime)
    arm_c_metrics, arm_c_q, arm_c_trunc, arm_c_p = await benchmark_arm(
        "C",
        "Python / ONNX Runtime + dual queues (embedding_server_v2.py --backend onnx)",
        [
            args.python_bin,
            "-B",
            str(ROOT / "scripts" / "embedding_server_v2.py"),
            "--backend",
            "onnx",
            "--onnx-dir",
            str(args.onnx_dir),
            "--host",
            "127.0.0.1",
            "--port",
            str(args.base_port + 2),
            "--threads",
            "2",
        ],
        base_env,
        args.base_port + 2,
        token,
        holdout,
        has_healthz=True,
        has_passages_endpoint=True,
    )

    # Arm D: Rust / ONNX Runtime + identical dual queues (isolates language)
    arm_d_metrics, arm_d_q, arm_d_trunc, arm_d_p = await benchmark_arm(
        "D",
        "Rust / ONNX Runtime (ort load-dynamic) + dual queues",
        [
            str(args.rust_bin),
            "--onnx-dir",
            str(args.onnx_dir),
            "--ort-dylib",
            str(ort_dylib),
            "--host",
            "127.0.0.1",
            "--port",
            str(args.base_port + 3),
            "--threads",
            "2",
        ],
        base_env,
        args.base_port + 3,
        token,
        holdout,
        has_healthz=True,
        has_passages_endpoint=True,
    )

    queries = holdout["queries"]
    passages = holdout["passages"]
    assert arm_b_p is not None and arm_c_p is not None and arm_d_p is not None

    # Independent 2x2 (query x passage) compatibility matrices for BOTH Python/ONNX (C) and Rust/ONNX (D) vs PyTorch (B) (H15, S11)
    matrix_python_onnx = {
        "pytorch_q_x_pytorch_p": evaluate_retrieval_pair(queries, passages, arm_b_q, arm_b_p),
        "pyonnx_q_x_pytorch_p": evaluate_retrieval_pair(queries, passages, arm_c_q, arm_b_p),
        "pytorch_q_x_pyonnx_p": evaluate_retrieval_pair(queries, passages, arm_b_q, arm_c_p),
        "pyonnx_q_x_pyonnx_p": evaluate_retrieval_pair(queries, passages, arm_c_q, arm_c_p),
        "query_vector_parity": evaluate_vector_parity(arm_b_q, arm_c_q),
        "passage_vector_parity": evaluate_vector_parity(arm_b_p, arm_c_p),
        "truncation_flags_identical": arm_b_trunc == arm_c_trunc,
    }
    matrix_rust_onnx = {
        "pytorch_q_x_pytorch_p": evaluate_retrieval_pair(queries, passages, arm_b_q, arm_b_p),
        "rustonnx_q_x_pytorch_p": evaluate_retrieval_pair(queries, passages, arm_d_q, arm_b_p),
        "pytorch_q_x_rustonnx_p": evaluate_retrieval_pair(queries, passages, arm_b_q, arm_d_p),
        "rustonnx_q_x_rustonnx_p": evaluate_retrieval_pair(queries, passages, arm_d_q, arm_d_p),
        "query_vector_parity": evaluate_vector_parity(arm_b_q, arm_d_q),
        "passage_vector_parity": evaluate_vector_parity(arm_b_p, arm_d_p),
        "truncation_flags_identical": arm_b_trunc == arm_d_trunc,
    }
    py_vs_rust_onnx = {
        "query_vector_parity": evaluate_vector_parity(arm_c_q, arm_d_q),
        "passage_vector_parity": evaluate_vector_parity(arm_c_p, arm_d_p),
    }

    report = {
        "schema": "getstudy-stage4-benchmark-v1",
        "holdout": {
            "passages": len(passages),
            "queries": len(queries),
            "truncation_witness_expected": True,
            "arm_a_matches_arm_b_parity": evaluate_vector_parity(arm_a_q, arm_b_q),
            "arm_a_truncation_matches_arm_b": arm_a_trunc == arm_b_trunc,
        },
        "arms": {
            "A": arm_a_metrics,
            "B": arm_b_metrics,
            "C": arm_c_metrics,
            "D": arm_d_metrics,
        },
        "compatibility_2x2": {
            "python_onnx_vs_pytorch": matrix_python_onnx,
            "rust_onnx_vs_pytorch": matrix_rust_onnx,
            "rust_onnx_vs_python_onnx": py_vs_rust_onnx,
        },
    }
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python-bin", default=sys.executable)
    parser.add_argument("--onnx-dir", required=True, type=Path)
    parser.add_argument("--rust-bin", required=True, type=Path)
    parser.add_argument("--base-port", type=int, default=18090)
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()

    report = asyncio.run(run_all(args))
    formatted = json.dumps(report, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(formatted + "\n", encoding="utf-8")
    print(formatted)


if __name__ == "__main__":
    main()
