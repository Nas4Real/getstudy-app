"""Loopback crop service. A private HTTPS proxy is required for remote callers."""

import argparse
from hashlib import sha256
from hmac import compare_digest, new as new_hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import threading
from time import monotonic, time
from uuid import UUID

from document_crop import CropUnavailable, DockerDocumentCrop, SupabaseCropSupervisor
from document_types import crop_bounds


SIGNATURE_CONTEXT = b"getstudy-crop-v1:"
CROP_PATH = "/v1/document-crop"
MAX_BODY = 8192
GRANT_LIFETIME = 20
MAX_CONCURRENT_CROPS = 8
TOTAL_READ_DEADLINE_SECONDS = 3.0


def decode_grant(body, signature, secret, now):
    digest = new_hmac(secret, SIGNATURE_CONTEXT + body, sha256).hexdigest()
    if not signature or len(signature) != 64 or not compare_digest(digest, signature):
        raise CropUnavailable("Invalid crop grant")
    grant = json.loads(body)
    if type(grant["expires"]) is not int or not now < grant["expires"] <= now + GRANT_LIFETIME:
        raise CropUnavailable("Expired crop grant")
    UUID(grant["nonce"])
    source = grant["source"]
    UUID(source["storage_object_id"])
    version = source["storage_version"]
    if (version is not None and not isinstance(version, str)) or not re.fullmatch(r"[0-9a-f]{64}", source["source_sha256"]):
        raise ValueError("Invalid crop source")
    crop_bounds(source["bounds"])
    return grant


def handler(supervisor, secret):
    seen = {}
    seen_lock = threading.Lock()
    concurrency_sem = threading.BoundedSemaphore(MAX_CONCURRENT_CROPS)

    class CropHandler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self._read_deadline = monotonic() + TOTAL_READ_DEADLINE_SECONDS
            self.connection.settimeout(TOTAL_READ_DEADLINE_SECONDS)

        def _read_exact_with_deadline(self, length):
            chunks = []
            remaining = length
            while remaining > 0:
                left = self._read_deadline - monotonic()
                if left <= 0:
                    raise TimeoutError("Total request read deadline exceeded")
                self.connection.settimeout(left)
                chunk = self.rfile.read(remaining)
                if not chunk:
                    break
                chunks.append(chunk)
                remaining -= len(chunk)
            return b"".join(chunks)

        def log_message(self, format, *args):
            # Request details and tokens stay outside access logs.
            pass

        def respond(self, status, png=b""):
            try:
                self.send_response(status)
                self.send_header("Cache-Control", "private, no-store")
                self.send_header("Content-Length", str(len(png)))
                if png:
                    self.send_header("Content-Type", "image/png")
                self.end_headers()
                if png:
                    self.wfile.write(png)
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                # Ask may have hit its shorter request deadline.
                pass

        def do_POST(self):
            if self.path != CROP_PATH:
                self.respond(404)
                return
            if not concurrency_sem.acquire(blocking=False):
                self.respond(503)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 1 <= length <= MAX_BODY or self.headers.get("Transfer-Encoding"):
                    self.respond(413)
                    return
                body = self._read_exact_with_deadline(length)
                if len(body) != length:
                    self.respond(400)
                    return
                now = int(time())
                grant = decode_grant(body, self.headers.get("X-GetStudy-Crop-Signature"), secret, now)
                with seen_lock:
                    for nonce in tuple(seen):
                        if seen[nonce] <= now:
                            del seen[nonce]
                    nonce = grant["nonce"]
                    if nonce in seen:
                        self.respond(409)
                        return
                    if len(seen) >= 256:
                        self.respond(503)
                        return
                    seen[nonce] = grant["expires"]
                png = supervisor.crop(grant["session"], grant["documentId"], grant["page"], grant["region"],
                                      expected=grant["source"])
                if time() >= grant["expires"]:
                    raise CropUnavailable("Expired crop grant")
            except TimeoutError:
                self.respond(408)
                return
            except CropUnavailable:
                self.respond(403)
                return
            except (KeyError, ValueError, TypeError):
                self.respond(400)
                return
            except (OSError, RuntimeError):
                self.respond(503)
                return
            finally:
                concurrency_sem.release()
            self.respond(200, png)

    return CropHandler


class BoundedCropHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8743)
    args = parser.parse_args()
    secret = bytes.fromhex(os.environ["GETSTUDY_CROP_SECRET"])
    if len(secret) != 32:
        raise ValueError("GETSTUDY_CROP_SECRET must contain 32 hex-encoded bytes")
    supervisor = SupabaseCropSupervisor(
        os.environ["SUPABASE_URL"], os.environ["SUPABASE_PUBLISHABLE_KEY"],
        DockerDocumentCrop(os.environ["GETSTUDY_PARSER_IMAGE"]),
    )
    with BoundedCropHTTPServer(("127.0.0.1", args.port), handler(supervisor, secret)) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
