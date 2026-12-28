"""Unit tests for Option 1B ONNX artifact packaging, independent digest pinning, tar-slip safety, and zero-index_pdf decoupling."""

import io
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embedding_constants
import export_e5_onnx
import verify_onnx_artifact


def _make_valid_bundle(root: Path):
    model_path = root / "model.onnx"
    model_path.write_bytes(b"deterministic-fake-onnx-graph-bytes-v1")
    files_meta = {}
    for rel in export_e5_onnx.REQUIRED_SNAPSHOT_FILES:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f"bundle-content:{rel}\n", encoding="utf-8")
        files_meta[rel] = {
            "sha256": export_e5_onnx.sha256_file(target),
            "bytes": target.stat().st_size,
        }

    manifest = {
        "schema": "getstudy-onnx-export-manifest-v1",
        "exported_at_utc": "2026-12-28T00:00:00Z",
        "model": {
            "id": embedding_constants.E5_MODEL,
            "revision": embedding_constants.E5_REVISION,
            "embedding_space": embedding_constants.EMBEDDING_SPACE,
        },
        "onnx": {
            "file": "model.onnx",
            "sha256": export_e5_onnx.sha256_file(model_path),
            "bytes": model_path.stat().st_size,
            "opset": 17,
        },
        "files": files_meta,
        "toolchain": {
            "python": "3.13.0",
            "machine": "x86_64",
            "onnxruntime": "1.32.0",
            "onnxruntime_shared_library": None,
        },
    }
    (root / "onnx-export-manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    sbom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "components": [],
    }
    (root / "onnx-sbom.cdx.json").write_text(
        json.dumps(sbom, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return manifest


class OnnxArtifactOption1BTests(unittest.TestCase):
    def test_constants_module_is_shared_without_importing_index_pdf(self):
        self.assertEqual(embedding_constants.E5_MODEL, "intfloat/multilingual-e5-small")
        self.assertEqual(embedding_constants.E5_REVISION, "614241f622f53c4eeff9890bdc4f31cfecc418b3")
        self.assertEqual(embedding_constants.EMBEDDING_SPACE, "multilingual-e5-small:v1:384")
        self.assertEqual(embedding_constants.EMBEDDING_DIM, 384)
        self.assertEqual(embedding_constants.MAX_INPUT_TOKENS, 512)
        self.assertEqual(embedding_constants.ROUND_DECIMALS, 7)

    def test_package_bundle_is_reproducible_and_extract_verifies_pinned_digest(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "bundle"
            src.mkdir()
            _make_valid_bundle(src)

            tar1 = tmp_path / "artifact1.tar.gz"
            tar2 = tmp_path / "artifact2.tar.gz"
            meta1 = verify_onnx_artifact.package_bundle(src, tar1, check_ort_dylib=False)
            meta2 = verify_onnx_artifact.package_bundle(src, tar2, check_ort_dylib=False)

            self.assertEqual(meta1["artifact_sha256"], meta2["artifact_sha256"])
            self.assertEqual(tar1.read_bytes(), tar2.read_bytes())

            dest = tmp_path / "out"
            verified = verify_onnx_artifact.extract_and_verify_artifact(
                tar1,
                dest,
                expected_artifact_sha256=meta1["artifact_sha256"],
                check_ort_dylib=False,
            )
            self.assertEqual(verified["model"]["revision"], embedding_constants.E5_REVISION)
            self.assertTrue((dest / "model.onnx").is_file())
            self.assertTrue((dest / "1_Pooling" / "config.json").is_file())

    def test_extract_rejects_wrong_pinned_digest_before_writing_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "bundle"
            src.mkdir()
            _make_valid_bundle(src)
            tar_path = tmp_path / "artifact.tar.gz"
            verify_onnx_artifact.package_bundle(src, tar_path, check_ort_dylib=False)

            dest = tmp_path / "out-bad"
            with self.assertRaisesRegex(ValueError, "Artifact SHA-256 mismatch"):
                verify_onnx_artifact.extract_and_verify_artifact(
                    tar_path,
                    dest,
                    expected_artifact_sha256="0" * 64,
                    check_ort_dylib=False,
                )
            self.assertFalse((dest / "model.onnx").exists())

    def test_extract_rejects_tar_traversal_and_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bad_tar = tmp_path / "evil.tar.gz"
            with tarfile.open(bad_tar, "w:gz") as tf:
                info = tarfile.TarInfo(name="../escape.txt")
                payload = b"pwn"
                info.size = len(payload)
                tf.addfile(info, io.BytesIO(payload))
            bad_sha = export_e5_onnx.sha256_file(bad_tar)
            with self.assertRaisesRegex(ValueError, "Unsafe archive member path"):
                verify_onnx_artifact.extract_and_verify_artifact(
                    bad_tar,
                    tmp_path / "out-traversal",
                    expected_artifact_sha256=bad_sha,
                    check_ort_dylib=False,
                )

            sym_tar = tmp_path / "sym.tar.gz"
            with tarfile.open(sym_tar, "w:gz") as tf:
                info = tarfile.TarInfo(name="model.onnx")
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
                tf.addfile(info)
            sym_sha = export_e5_onnx.sha256_file(sym_tar)
            with self.assertRaisesRegex(ValueError, "Unsupported archive member type"):
                verify_onnx_artifact.extract_and_verify_artifact(
                    sym_tar,
                    tmp_path / "out-sym",
                    expected_artifact_sha256=sym_sha,
                    check_ort_dylib=False,
                )

    def test_extract_rejects_dot_slash_prefix_traversal_and_empty_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            for evil_name in ("./../model.onnx", "./../../1_Pooling/config.json", "./..", "./"):
                evil_tar = tmp_path / f"evil_{abs(hash(evil_name))}.tar.gz"
                with tarfile.open(evil_tar, "w:gz") as tf:
                    info = tarfile.TarInfo(name=evil_name)
                    payload = b"pwn"
                    info.size = len(payload)
                    tf.addfile(info, io.BytesIO(payload))
                evil_sha = export_e5_onnx.sha256_file(evil_tar)
                with self.assertRaisesRegex(ValueError, "Unsafe archive member path"):
                    verify_onnx_artifact.extract_and_verify_artifact(
                        evil_tar,
                        tmp_path / f"out_{abs(hash(evil_name))}",
                        expected_artifact_sha256=evil_sha,
                        check_ort_dylib=False,
                    )

    def test_build_onnx_workflow_uses_holdout_text_key_and_no_query_key(self):
        repo_root = Path(__file__).resolve().parent.parent
        holdout = json.loads((repo_root / "scripts" / "eval" / "multilingual-e5-holdout.json").read_text(encoding="utf-8"))
        self.assertTrue(all("text" in q and "query" not in q for q in holdout["queries"]))
        parity_src = (repo_root / "scripts" / "onnx_parity_check.py").read_text(encoding="utf-8")
        self.assertIn('q["text"]', parity_src)
        self.assertNotIn('q["query"]', parity_src)
        workflow_src = (repo_root / ".github" / "workflows" / "build-onnx-artifact.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", workflow_src)
        self.assertIn("onnx_parity_check.py verify-parity", workflow_src)
        self.assertIn("refs/heads/main", workflow_src)
        self.assertIn("Refusing to overwrite existing immutable release", workflow_src)
        self.assertNotIn("<<PY", workflow_src)

    def test_extract_rejects_unexpected_extra_file_inside_artifact(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            extra_tar = tmp_path / "extra.tar.gz"
            with tarfile.open(extra_tar, "w:gz") as tf:
                info = tarfile.TarInfo(name="malicious.py")
                payload = b"print('hi')"
                info.size = len(payload)
                tf.addfile(info, io.BytesIO(payload))
            extra_sha = export_e5_onnx.sha256_file(extra_tar)
            with self.assertRaisesRegex(ValueError, "Unexpected archive member"):
                verify_onnx_artifact.extract_and_verify_artifact(
                    extra_tar,
                    tmp_path / "out-extra",
                    expected_artifact_sha256=extra_sha,
                    check_ort_dylib=False,
                )


if __name__ == "__main__":
    unittest.main()
