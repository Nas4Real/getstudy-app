"""End-to-end Stage 5 bidirectional cutover & rollback tests for RemotePassageEmbedder <-> embedding_server_v2 (Fault #12)."""

import json
import math
import socket
import sys
import threading
import time
import unittest
from pathlib import Path

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embedding_server_v2
import index_pdf


class FakeOnnxBackend:
    name = "python-onnx-unit"

    def _vec(self, seed: int) -> list[float]:
        raw = [math.sin(seed + i * 0.17) for i in range(384)]
        norm = math.sqrt(sum(v * v for v in raw))
        return [round(v / norm, 7) for v in raw]

    def encode_queries(self, texts):
        return [self._vec(i + 1) for i, _ in enumerate(texts)], [len(t) > 1200 for t in texts]

    def encode_passages(self, texts):
        return [self._vec(i + 100) for i, _ in enumerate(texts)], [len(t) > 1200 for t in texts]


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Stage5CutoverTests(unittest.TestCase):
    def test_parse_embeddings_service_config_validates_scheme_host_and_token(self):
        tok = "stage5-valid-token-1234567890abcdef"
        # Unset -> None (instant rollback to local PyTorch)
        self.assertIsNone(index_pdf.parse_embeddings_service_config({}))

        # Loopback HTTP accepted
        ep, t = index_pdf.parse_embeddings_service_config(
            {"GETSTUDY_EMBEDDINGS_SERVICE_URL": "http://127.0.0.1:8091", "GETSTUDY_EMBEDDINGS_TOKEN": tok}
        )
        self.assertEqual(ep, "http://127.0.0.1:8091/embed-passages")
        self.assertEqual(t, tok)

        # Remote HTTPS accepted
        ep2, _ = index_pdf.parse_embeddings_service_config(
            {"GETSTUDY_EMBEDDINGS_SERVICE_URL": "https://embed.private.example", "GETSTUDY_EMBEDDINGS_TOKEN": tok}
        )
        self.assertEqual(ep2, "https://embed.private.example/embed-passages")

        # Non-loopback HTTP rejected
        with self.assertRaises(ValueError):
            index_pdf.parse_embeddings_service_config(
                {"GETSTUDY_EMBEDDINGS_SERVICE_URL": "http://10.0.0.5:8091", "GETSTUDY_EMBEDDINGS_TOKEN": tok}
            )

        # Embedded credentials rejected
        with self.assertRaises(ValueError):
            index_pdf.parse_embeddings_service_config(
                {"GETSTUDY_EMBEDDINGS_SERVICE_URL": "https://user:pass@embed.private.example", "GETSTUDY_EMBEDDINGS_TOKEN": tok}
            )

        # Short token rejected
        with self.assertRaises(ValueError):
            index_pdf.parse_embeddings_service_config(
                {"GETSTUDY_EMBEDDINGS_SERVICE_URL": "http://127.0.0.1:8091", "GETSTUDY_EMBEDDINGS_TOKEN": "short"}
            )

    def test_live_remote_passage_embedder_against_embedding_server_v2(self):
        token = "stage5-live-e2e-token-1234567890abcd"
        port = _free_port()
        app = embedding_server_v2.create_app(FakeOnnxBackend(), token)
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error", access_log=False)
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 5.0
            while not server.started and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(server.started, "uvicorn test server failed to start")

            endpoint, tok = index_pdf.parse_embeddings_service_config(
                {
                    "GETSTUDY_EMBEDDINGS_SERVICE_URL": f"http://127.0.0.1:{port}",
                    "GETSTUDY_EMBEDDINGS_TOKEN": token,
                }
            )
            remote = index_pdf.RemotePassageEmbedder(endpoint, tok)

            # Delegation via index_pdf.embed_text(..., "passage: ")
            vecs = index_pdf.embed_text(remote, ["Théorème de Cauchy", "قانون سنيل ديكارت"], "passage: ")
            self.assertEqual(len(vecs), 2)
            self.assertEqual(len(vecs[0]), 384)
            norm = math.sqrt(sum(x * x for x in vecs[0]))
            self.assertGreaterEqual(norm, 0.99)
            self.assertLessEqual(norm, 1.01)

            # Wrong token fails closed with HTTPError 401
            bad_remote = index_pdf.RemotePassageEmbedder(endpoint, "wrong-token-1234567890abcdef1234")
            with self.assertRaises(Exception):
                bad_remote.embed_passages(["should fail"])
        finally:
            server.should_exit = True
            thread.join(timeout=5.0)


if __name__ == "__main__":
    unittest.main()
