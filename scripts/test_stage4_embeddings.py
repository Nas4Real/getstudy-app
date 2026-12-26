"""Unit tests for Stage 4 holdout, ONNX provenance verification (H17), and dual-queue scheduler (H07/H19)."""

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import export_e5_onnx
import embedding_server_v2


class FakeBackend:
    name = "fake-unit"

    def encode_queries(self, texts):
        vecs = [[1.0 / (384 ** 0.5)] * 384 for _ in texts]
        trunc = [len(t) > 1000 for t in texts]
        return vecs, trunc

    def encode_passages(self, texts):
        vecs = [[1.0 / (384 ** 0.5)] * 384 for _ in texts]
        trunc = [len(t) > 1000 for t in texts]
        return vecs, trunc


class HoldoutDatasetTests(unittest.TestCase):
    def test_multilingual_holdout_covers_fr_ar_en_ocr_math_and_truncation(self):
        path = Path(__file__).resolve().parent / "eval" / "multilingual-e5-holdout.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(data["schema"], "getstudy-multilingual-e5-holdout-v1")
        passages = data["passages"]
        queries = data["queries"]
        self.assertGreaterEqual(len(passages), 20)
        self.assertGreaterEqual(len(queries), 20)

        p_ids = {p["id"] for p in passages}
        self.assertEqual(len(p_ids), len(passages))
        langs = {p["lang"] for p in passages}
        self.assertTrue({"fr", "en", "ar", "fr-ocr", "ar-fr"}.issubset(langs))

        categories = {q["category"] for q in queries}
        self.assertTrue(
            {"fr_paraphrase", "arabic_diacritics", "ocr_noisy", "cross_subject_ambiguity", "truncation_witness_h04"}.issubset(
                categories
            )
        )
        trunc_witnesses = [q for q in queries if q.get("expect_truncated")]
        self.assertGreaterEqual(len(trunc_witnesses), 1)
        for q in queries:
            self.assertIn(q["expected_id"], p_ids)
            for neg in q.get("hard_negative_ids", []):
                self.assertIn(neg, p_ids)
                self.assertNotEqual(neg, q["expected_id"])


class OnnxManifestVerificationTests(unittest.TestCase):
    def _make_valid_bundle(self, root: Path):
        model_path = root / "model.onnx"
        model_path.write_bytes(b"fake-onnx-graph")
        files_meta = {}
        for rel in export_e5_onnx.REQUIRED_SNAPSHOT_FILES:
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"content:{rel}", encoding="utf-8")
            files_meta[rel] = {"sha256": export_e5_onnx.sha256_file(p), "bytes": p.stat().st_size}

        manifest = {
            "schema": "getstudy-onnx-export-manifest-v1",
            "model": {
                "id": export_e5_onnx.E5_MODEL,
                "revision": export_e5_onnx.E5_REVISION,
                "embedding_space": export_e5_onnx.EMBEDDING_SPACE,
            },
            "onnx": {
                "file": "model.onnx",
                "sha256": export_e5_onnx.sha256_file(model_path),
                "bytes": model_path.stat().st_size,
            },
            "files": files_meta,
            "toolchain": {"onnxruntime_shared_library": None},
        }
        (root / "onnx-export-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (root / "onnx-sbom.cdx.json").write_text(json.dumps({"bomFormat": "CycloneDX", "specVersion": "1.5"}), encoding="utf-8")

    def test_verify_bundle_accepts_valid_and_rejects_tampering(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._make_valid_bundle(root)
            verified = export_e5_onnx.verify_bundle(root, check_ort_dylib=False)
            self.assertEqual(verified["model"]["revision"], export_e5_onnx.E5_REVISION)

            # Tamper tokenizer.json -> fail closed
            (root / "tokenizer.json").write_text("tampered", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "tokenizer.json SHA-256 mismatch"):
                export_e5_onnx.verify_bundle(root, check_ort_dylib=False)

            # Restore tokenizer, tamper model.onnx -> fail closed
            self._make_valid_bundle(root)
            (root / "model.onnx").write_bytes(b"corrupted-onnx")
            with self.assertRaisesRegex(ValueError, "model.onnx SHA-256 mismatch"):
                export_e5_onnx.verify_bundle(root, check_ort_dylib=False)

            # Restore, corrupt SBOM -> fail closed
            self._make_valid_bundle(root)
            (root / "onnx-sbom.cdx.json").write_text(json.dumps({"bomFormat": "invalid"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Invalid SBOM"):
                export_e5_onnx.verify_bundle(root, check_ort_dylib=False)


class DualQueueSchedulerTests(unittest.TestCase):
    def test_priority_antistarvation_and_bounded_token_budgets(self):
        async def run():
            order = []

            class RecordingBackend(FakeBackend):
                def encode_queries(self, texts):
                    order.append(("q", texts[0]))
                    return super().encode_queries(texts)

                def encode_passages(self, texts):
                    order.append(("p", texts[0]))
                    return super().encode_passages(texts)

            sched = embedding_server_v2.DualQueueScheduler(
                RecordingBackend(),
                max_interactive_tokens=20,
                max_background_tokens=50,
            )
            # Enqueue 6 interactive items and 2 background items before starting worker loop
            futs = []
            for i in range(5):
                futs.append(asyncio.create_task(sched.submit("query", [f"q{i}"], 2.0, 2.0)))
            futs.append(asyncio.create_task(sched.submit("passages", ["bg0"], 2.0, 2.0)))
            futs.append(asyncio.create_task(sched.submit("passages", ["bg1"], 2.0, 2.0)))
            await asyncio.sleep(0)  # Let tasks enqueue

            # Enqueueing interactive beyond max_interactive_tokens raises OverflowError immediately
            with self.assertRaises(OverflowError):
                await sched.submit("query", ["x" * 100], 1.0, 1.0)

            sched.start()
            try:
                await asyncio.gather(*futs)
            finally:
                await sched.stop()

            # First 4 are interactive, then 1 background (anti-starvation), then remaining interactive & background
            self.assertEqual([k for k, _ in order[:5]], ["q", "q", "q", "q", "p"])
            self.assertEqual(len(order), 7)

        asyncio.run(run())

    def test_background_micro_chunking_yields_to_interactive_mid_batch(self):
        async def run():
            events = []
            first_bg_started = asyncio.Event()
            loop = asyncio.get_running_loop()

            class PreemptibleBackend(FakeBackend):
                def encode_queries(self, texts):
                    events.append(("q", texts[0]))
                    return super().encode_queries(texts)

                def encode_passages(self, texts):
                    events.append(("p", texts[0]))
                    if texts[0] == "bg-0":
                        loop.call_soon_threadsafe(first_bg_started.set)
                        import time
                        time.sleep(0.05)
                    return super().encode_passages(texts)

            sched = embedding_server_v2.DualQueueScheduler(PreemptibleBackend())
            sched.start()
            try:
                bg_task = asyncio.create_task(
                    sched.submit("passages", ["bg-0", "bg-1", "bg-2", "bg-3"], 5.0, 5.0)
                )
                await first_bg_started.wait()
                # Interactive query arrives while bg-0 is running; must preempt before bg-1 finishes!
                q_vecs, q_trunc = await sched.submit("query", ["urgent-q"], 1.0, 2.0)
                self.assertEqual(len(q_vecs), 1)
                self.assertEqual(q_trunc, [False])
                bg_vecs, bg_trunc = await bg_task
                self.assertEqual(len(bg_vecs), 4)
                self.assertEqual(len(bg_trunc), 4)
            finally:
                await sched.stop()

            # Sequence must be bg-0 -> urgent-q -> bg-1 -> bg-2 -> bg-3 (zero HOL blocking!)
            self.assertEqual(events[0], ("p", "bg-0"))
            self.assertEqual(events[1], ("q", "urgent-q"))
            self.assertEqual(events[2:], [("p", "bg-1"), ("p", "bg-2"), ("p", "bg-3")])

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
