"""Keep the pinned GetStudy query encoder warm on a private CPU host."""

import argparse
import hmac
import json
import math
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import BoundedSemaphore

from index_pdf import E5_MODEL, E5_REVISION, embed_text, load_embedding_model


class EmbeddingServer(ThreadingHTTPServer):
    request_queue_size = 8

    def __init__(self, address, model, token):
        self.model = model
        self.authorization = ("Bearer " + token).encode()
        self.available = BoundedSemaphore(1)
        self.connections = BoundedSemaphore(8)
        super().__init__(address, EmbeddingHandler)

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()


class EmbeddingHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(2)
        super().setup()

    def log_message(self, *_):
        # Never log a query, request headers, or an untrusted path.
        pass

    def reply(self, status, payload):
        data = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def do_POST(self):
        if self.path != "/embed":
            return self.reply(404, {"error": "not_found"})
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), self.server.authorization):
            return self.reply(401, {"error": "unauthorized"})
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            return self.reply(415, {"error": "invalid_content_type"})
        size = self.headers.get("Content-Length", "")
        if not size.isascii() or not size.isdecimal() or len(size) > 4 or not 1 <= int(size) <= 4096:
            return self.reply(413, {"error": "invalid_size"})
        return self.embed(int(size))

    def embed(self, size):
        try:
            payload = json.loads(self.rfile.read(size))
            question = payload.get("question") if isinstance(payload, dict) else None
        except (TimeoutError, UnicodeError, ValueError, RecursionError):
            question = None
        if not isinstance(question, str) or not 1 <= len(question.strip()) <= 300:
            return self.reply(400, {"error": "invalid_question"})
        if not self.server.available.acquire(blocking=False):
            return self.reply(503, {"error": "busy"})
        try:
            vector, = embed_text(self.server.model, [question.strip()], "query: ")
            if len(vector) != 384 or not all(math.isfinite(value) for value in vector):
                vector = None
        except Exception:
            vector = None
        finally:
            self.server.available.release()
        if vector is None:
            return self.reply(503, {"error": "embedding_unavailable"})
        return self.reply(200, {"model": E5_MODEL, "revision": E5_REVISION, "embedding": vector})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8090)
    args = parser.parse_args()
    token = os.environ.get("GETSTUDY_EMBEDDINGS_TOKEN", "")
    if len(token) < 24 or not token.isascii() or not token.isprintable() or token != token.strip():
        parser.error("Set GETSTUDY_EMBEDDINGS_TOKEN to a random token of at least 24 ASCII characters.")
    print("Loading the pinned GetStudy E5 model.", flush=True)
    model = load_embedding_model()
    embed_text(model, ["GetStudy"], "query: ")
    with EmbeddingServer((args.host, args.port), model, token) as server:
        print(f"GetStudy E5 is ready on {args.host}:{args.port}.", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
