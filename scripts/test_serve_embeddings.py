"""Offline unit & concurrency SLO tests for scripts/serve_embeddings.py (Slice 0.4)."""

import http.client
import json
import math
import os
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import serve_embeddings  # noqa: E402
from index_pdf import E5_MODEL, E5_REVISION  # noqa: E402


TOKEN = "getstudy-test-embed-token-0123456789"


class _FakeTokenizer:
    """Deterministic whitespace/char-chunk tokenizer for offline truncation tests."""

    def __call__(self, text, add_special_tokens=True, truncation=False):
        # Count rough subword pieces: 1 token per 2 chars + 2 special tokens when enabled
        count = max(1, (len(text) + 1) // 2) + (2 if add_special_tokens else 0)
        return {"input_ids": list(range(count))}


class _FakeVector:
    def __init__(self, values):
        self._values = values

    def round(self, decimals):
        return _FakeVector([[round(v, decimals) for v in row] for row in self._values])

    def tolist(self):
        return self._values


class _FakeModel:
    def __init__(self, delay_seconds=0.0):
        self.delay_seconds = delay_seconds
        self.tokenizer = _FakeTokenizer()
        self.calls = 0
        self._lock = threading.Lock()

    def encode(self, texts, batch_size=16, normalize_embeddings=True, show_progress_bar=False):
        if self.delay_seconds > 0:
            time.sleep(self.delay_seconds)
        with self._lock:
            self.calls += 1
        unit = [1.0] + [0.0] * 383
        return _FakeVector([unit for _ in texts])


def _post_embed(port, body_bytes, *, token=TOKEN, content_type="application/json", path="/embed"):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        headers = {
            "Content-Type": content_type,
            "Content-Length": str(len(body_bytes)),
        }
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        conn.request("POST", path, body=body_bytes, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        return resp.status, resp.version, json.loads(raw.decode("utf-8"))
    finally:
        conn.close()


class ServeEmbeddingsTest(unittest.TestCase):
    def _start_server(self, model, acquire_timeout=0.35):
        server = serve_embeddings.EmbeddingServer(
            ("127.0.0.1", 0),
            model,
            TOKEN,
            acquire_timeout=acquire_timeout,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, server.server_address[1]

    def test_accepts_long_utf8_arabic_french_and_reports_truncation(self):
        model = _FakeModel()
        _, port = self._start_server(model)

        # Short French question -> not truncated
        short_body = json.dumps({"question": "Explique le théorème de Parseval."}).encode("utf-8")
        status, version, payload = _post_embed(port, short_body)
        self.assertEqual(status, 200)
        self.assertEqual(version, 10, "server must keep HTTP/1.0 (no keep-alive thread pinning)")
        self.assertEqual(payload["model"], E5_MODEL)
        self.assertEqual(payload["revision"], E5_REVISION)
        self.assertEqual(payload["space"], "multilingual-e5-small:v1:384")
        self.assertEqual(len(payload["embedding"]), 384)
        self.assertTrue(all(math.isfinite(x) for x in payload["embedding"]))
        self.assertIs(payload["truncated"], False)

        # 1,500-char UTF-8 Arabic + French math question (> 300 old cap, > 512 fake tokens) -> 200 + truncated=True
        arabic_french = ("ما هي متطابقة بارسيفال في متسلسلات فورييه؟ " + "Théorème de Parseval ∑|c_n|^2 ") * 22
        arabic_french = arabic_french[:1500]
        long_body = json.dumps({"question": arabic_french}, ensure_ascii=False).encode("utf-8")
        self.assertGreater(len(long_body), 2000)
        self.assertLessEqual(len(long_body), 16384)
        status, _, payload = _post_embed(port, long_body)
        self.assertEqual(status, 200)
        self.assertEqual(payload["space"], "multilingual-e5-small:v1:384")
        self.assertEqual(len(payload["embedding"]), 384)
        self.assertIs(payload["truncated"], True)

    def test_rejects_oversized_question_body_and_unauthorized_requests(self):
        model = _FakeModel()
        _, port = self._start_server(model)

        # > 2000 chars -> 400
        too_long_q = json.dumps({"question": "a" * 2001}).encode("utf-8")
        status, _, payload = _post_embed(port, too_long_q)
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"], "invalid_question")

        # > 16384 bytes body -> 413
        oversized_body = b'{"question":"' + (b"a" * 16400) + b'"}'
        status, _, payload = _post_embed(port, oversized_body)
        self.assertEqual(status, 413)
        self.assertEqual(payload["error"], "invalid_size")

        # Wrong token -> 401
        status, _, payload = _post_embed(port, b'{"question":"ok"}', token="wrong-token")
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"], "unauthorized")

    def test_bounded_wait_allows_short_overlap_and_explicitly_sheds_overload(self):
        # 1) Fast inference (30ms) with 350ms wait budget: 2 overlapping requests both succeed without 503.
        fast_model = _FakeModel(delay_seconds=0.03)
        _, fast_port = self._start_server(fast_model, acquire_timeout=0.35)
        body = json.dumps({"question": "Series de Fourier"}).encode("utf-8")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: _post_embed(fast_port, body)[0], range(2)))
        self.assertEqual(results, [200, 200])
        # Verify zero cross-account query caching (H05): identical queries both invoked model.encode
        self.assertEqual(fast_model.calls, 2)

        # 2) Saturated inference (250ms) with tight 60ms acquire timeout: excess requests receive explicit 503 busy.
        slow_model = _FakeModel(delay_seconds=0.25)
        _, slow_port = self._start_server(slow_model, acquire_timeout=0.06)
        with ThreadPoolExecutor(max_workers=3) as pool:
            statuses = list(pool.map(lambda _: _post_embed(slow_port, body)[0], range(3)))
        self.assertIn(200, statuses)
        self.assertIn(503, statuses)


if __name__ == "__main__":
    unittest.main()
