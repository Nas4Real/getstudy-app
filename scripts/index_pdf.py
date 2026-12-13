import argparse
from functools import partial
from hashlib import sha256
import json
import os
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, build_opener
from uuid import UUID

from document_http import RejectRedirects, supabase_origin
from document_types import MAX_FILE_BYTES, PDF_MIME
from parser_sandbox import DockerDocumentParser, EXTRACTION_TIMEOUT_SECONDS, PdfContentError, read_passages


POLL_SECONDS = 5
E5_MODEL = "intfloat/multilingual-e5-small"
E5_REVISION = "614241f622f53c4eeff9890bdc4f31cfecc418b3"


class PdfSourceUnavailable(ValueError):
    pass


class PdfLeaseLost(RuntimeError):
    pass


def load_embedding_model():
    try:
        import torch
        from sentence_transformers import SentenceTransformer
    except ImportError as exc:
        raise RuntimeError("Semantic indexing requires scripts/pdf-semantic-requirements.txt") from exc
    torch.set_num_threads(2)
    return SentenceTransformer(E5_MODEL, revision=E5_REVISION, device="cpu",
                               trust_remote_code=False, local_files_only=True)


def embed_text(model, texts, prefix):
    vectors = model.encode(
        [prefix + text for text in texts],
        batch_size=16,
        normalize_embeddings=True,
        show_progress_bar=False,
    )
    return vectors.round(7).tolist()


def extract_in_subprocess(file_bytes, mime_type=PDF_MIME, *, include_pages=False):
    # The extraction processes receive file bytes and runtime settings.
    parser_env = {name: value for name, value in os.environ.items()
                  if name.upper() in {"SYSTEMROOT", "WINDIR", "PATH", "TMP", "TEMP", "LANG", "LC_ALL",
                                      "TESSDATA_PREFIX", "GETSTUDY_OCR_LANGS"}}
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "extract_document.py")
    command = [sys.executable, "-E", "-s", "-B", script, mime_type]
    if include_pages:
        command.append("--with-pages")
    result = subprocess.run(
        command,
        input=file_bytes,
        capture_output=True,
        env=parser_env,
        timeout=EXTRACTION_TIMEOUT_SECONDS,
    )
    if result.returncode == 2:
        raise PdfContentError(result.stderr.decode("utf-8", errors="replace").strip())
    if result.returncode != 0:
        message = result.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(message or f"Document parser exited with status {result.returncode}")
    return read_passages(result.stdout, mime_type, include_pages=include_pages)


class SupabaseIndexer:
    def __init__(self, origin, key, embedding_model=None, *, extractor=None):
        origin, local = supabase_origin(origin)
        if not key:
            raise ValueError("Set SUPABASE_INDEXER_KEY to the worker's Supabase key")
        if extractor is None:
            parser_image = os.environ.get("GETSTUDY_PARSER_IMAGE")
            if not parser_image and not local:
                raise ValueError("Set GETSTUDY_PARSER_IMAGE for hosted document indexing")
            extractor = (DockerDocumentParser(parser_image, include_pages=True) if parser_image
                         else partial(extract_in_subprocess, include_pages=True))
        self.origin = origin
        self.extract = extractor
        self.embedding_model = embedding_model
        self.headers = {"apikey": key}
        if not key.startswith("sb_"):
            self.headers["Authorization"] = "Bearer " + key
        self.opener = build_opener(RejectRedirects())

    def request(self, path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
        headers = self.headers.copy()
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
            if len(body) > max_payload:
                raise ValueError("PDF exceeds the indexing request size limit")

        request = Request(self.origin + path, data=body, headers=headers)
        try:
            with self.opener.open(request, timeout=30) as response:
                result = response.read(max_bytes + 1)
        except HTTPError as exc:
            exc.close()
            raise ValueError(f"Supabase returned HTTP {exc.code} for {request.get_method()} {path}") from None
        if len(result) > max_bytes:
            raise ValueError("Supabase response exceeds the configured size limit")
        return result

    def renew_job(self, job):
        valid = json.loads(self.request("/rest/v1/rpc/renew_pdf_index_job", payload={
            "p_job_id": job["job_id"],
            "p_attempt": job["attempt"],
        }))
        if not valid:
            raise PdfLeaseLost("Lease no longer held")

    def index_document(self, document_id, job=None):
        source = json.loads(self.request("/rest/v1/rpc/get_document_index_source", payload={
            "p_document_id": document_id,
        }))
        if len(source) != 1:
            raise PdfSourceUnavailable("Uploaded document not found or unsupported")

        source = source[0]
        if job and (
            source["storage_object_id"], source["storage_version"]
        ) != (job["storage_object_id"], job["storage_version"]):
            raise PdfSourceUnavailable("Uploaded document version has changed")

        storage_path = quote(source["storage_path"], safe="/")
        file_bytes = self.request(
            "/storage/v1/object/authenticated/study-documents/" + storage_path,
            max_bytes=MAX_FILE_BYTES,
        )
        if job:
            self.renew_job(job)
        extraction = self.extract(file_bytes, source["mime_type"])
        passages = extraction["passages"] if isinstance(extraction, dict) else extraction
        if job:
            self.renew_job(job)

        embeddings = None
        if self.embedding_model is not None:
            texts = [passage["passage"] for passage in passages]
            embeddings = []
            next_renewal = 0.0
            for first in range(0, len(texts), 16):
                if job and time.monotonic() >= next_renewal:
                    self.renew_job(job)
                    next_renewal = time.monotonic() + 45
                embeddings.extend(embed_text(self.embedding_model, texts[first:first + 16], "passage: "))

        if job:
            endpoint = "/rest/v1/rpc/publish_pdf_index_job"
            payload = {
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
                "p_passages": passages,
                "p_embeddings": embeddings,
            }
            if isinstance(extraction, dict):
                endpoint = "/rest/v1/rpc/publish_pdf_evidence_job"
                payload.update(p_source_sha256=sha256(file_bytes).hexdigest(), p_pages=extraction["pages"])
            published = json.loads(self.request(endpoint, payload=payload, max_payload=10_000_000))
            if published is None:
                raise PdfLeaseLost("Lease no longer held")
            return published

        payload = {
            "p_document_id": document_id,
            "p_storage_object_id": source["storage_object_id"],
            "p_storage_version": source["storage_version"],
            "p_passages": passages,
        }
        if embeddings is None:
            return json.loads(self.request("/rest/v1/rpc/replace_document_pdf_passages", payload=payload))

        payload["p_embeddings"] = embeddings
        return json.loads(self.request("/rest/v1/rpc/replace_document_pdf_passages_with_embeddings",
                                       payload=payload, max_payload=10_000_000))


def process_next_job(indexer):
    jobs = json.loads(indexer.request("/rest/v1/rpc/claim_pdf_index_job", payload={}))
    if not jobs:
        return False

    job = jobs[0]
    outcome = "failed"
    if job["attempt"] <= 3:
        try:
            count = indexer.index_document(job["document_id"], job=job)
            print(f"PDF job {job['job_id']}: indexed {count} passages.", flush=True)
            return True
        except PdfLeaseLost:
            print(f"PDF job {job['job_id']}: lease no longer held.", file=sys.stderr, flush=True)
            return True
        except PdfSourceUnavailable:
            print(f"PDF job {job['job_id']}: source was removed or replaced.", flush=True)
            outcome = "done"
        except PdfContentError as exc:
            print(f"PDF job {job['job_id']}: {exc}", file=sys.stderr, flush=True)
        except (ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
            print(f"PDF job {job['job_id']}, attempt {job['attempt']}: {exc}", file=sys.stderr, flush=True)
            outcome = "retry"

    finished = json.loads(indexer.request("/rest/v1/rpc/finish_pdf_index_job", payload={
        "p_job_id": job["job_id"],
        "p_attempt": job["attempt"],
        "p_outcome": outcome,
    }))
    if not finished:
        print(f"PDF job {job['job_id']}: lease no longer held.", file=sys.stderr, flush=True)
    return True


def run_worker(indexer, once):
    if once:
        process_next_job(indexer)
        return

    while True:
        try:
            if process_next_job(indexer):
                continue
        except (ValueError, OSError) as exc:
            print(f"PDF worker: {exc}", file=sys.stderr, flush=True)
        time.sleep(POLL_SECONDS)


def main():
    parser = argparse.ArgumentParser(description="Index uploaded GetStudy PDFs and images.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("document_id", nargs="?", type=UUID)
    mode.add_argument("--worker", action="store_true", help="Consume the document indexing queue.")
    mode.add_argument("--embed-query", action="store_true", help="Read a query from stdin and write its embedding.")
    parser.add_argument("--once", action="store_true", help="In worker mode, process at most one job.")
    args = parser.parse_args()
    if args.once and not args.worker:
        parser.error("--once requires --worker")
    try:
        if args.embed_query:
            query = sys.stdin.buffer.read(1201).decode("utf-8").strip()
            if not 1 <= len(query) <= 300:
                raise ValueError("Enter a query between 1 and 300 characters")
            print(json.dumps(embed_text(load_embedding_model(), [query], "query: ")[0],
                             separators=(",", ":"), allow_nan=False))
            return 0
        model = load_embedding_model() if os.environ.get("GETSTUDY_PDF_SEMANTIC") == "1" else None
        indexer = SupabaseIndexer(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_INDEXER_KEY", ""), model)
        if args.worker:
            run_worker(indexer, args.once)
            return 0
        count = indexer.index_document(str(args.document_id))
    except (ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        print(f"Indexing failed: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    print(f"Indexed {count} passages.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
