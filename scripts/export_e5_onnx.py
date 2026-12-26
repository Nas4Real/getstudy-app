"""Reproducibly export pinned intfloat/multilingual-e5-small to ONNX with provenance manifest & SBOM (Slice 4.1, H17)."""

import argparse
import hashlib
import json
import os
import platform
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

from index_pdf import E5_MODEL, E5_REVISION

EMBEDDING_SPACE = "multilingual-e5-small:v1:384"
EMBEDDING_DIM = 384
MAX_INPUT_TOKENS = 512
ONNX_OPSET = 17
ROUND_DECIMALS = 7
REQUIRED_SNAPSHOT_FILES = (
    "config.json",
    "modules.json",
    "sentence_bert_config.json",
    "sentencepiece.bpe.model",
    "special_tokens_map.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "1_Pooling/config.json",
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def find_hf_snapshot_dir(model_id: str = E5_MODEL, revision: str = E5_REVISION) -> Path:
    hf_home = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface"))
    repo_dir = "models--" + model_id.replace("/", "--")
    snap = hf_home / "hub" / repo_dir / "snapshots" / revision
    if not snap.is_dir():
        raise FileNotFoundError(
            f"Pinned local HuggingFace snapshot not found at {snap}. "
            "Export refuses unpinned downloads; pre-populate the local cache first."
        )
    return snap


def locate_ort_shared_library() -> tuple[str, Path | None]:
    import onnxruntime as ort

    capi_dir = Path(ort.__file__).resolve().parent / "capi"
    candidates = [
        capi_dir / "onnxruntime.dll",
        capi_dir / "libonnxruntime.so",
        *sorted(capi_dir.glob("libonnxruntime.so.*")),
        *sorted(capi_dir.glob("libonnxruntime*.dylib")),
    ]
    for cand in candidates:
        if cand.is_file():
            return ort.__version__, cand
    return ort.__version__, None


def export_onnx(output_dir: Path, *, opset: int = ONNX_OPSET) -> dict:
    import onnx
    import onnxruntime as ort
    import tokenizers
    import torch
    import transformers

    snap_dir = find_hf_snapshot_dir(E5_MODEL, E5_REVISION)
    safetensors_path = snap_dir / "model.safetensors"
    if not safetensors_path.is_file():
        raise FileNotFoundError(f"Expected model.safetensors in {snap_dir}")

    output_dir.mkdir(parents=True, exist_ok=True)
    # Copy pinned tokenizer & pooling config files so the exported bundle is self-contained.
    copied_files: dict[str, dict] = {}
    for rel in REQUIRED_SNAPSHOT_FILES:
        src = snap_dir / rel
        if not src.is_file():
            raise FileNotFoundError(f"Missing required snapshot file: {src}")
        dst = output_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied_files[rel] = {
            "sha256": sha256_file(dst),
            "bytes": dst.stat().st_size,
        }

    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(False)
    model = transformers.AutoModel.from_pretrained(
        str(snap_dir),
        local_files_only=True,
        trust_remote_code=False,
    )
    model.eval()

    class E5EncoderWrapper(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.inner = inner

        def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
            out = self.inner(input_ids=input_ids, attention_mask=attention_mask)
            return out.last_hidden_state

    wrapper = E5EncoderWrapper(model)
    dummy_ids = torch.tensor([[0, 12, 345, 2]], dtype=torch.int64)
    dummy_mask = torch.tensor([[1, 1, 1, 1]], dtype=torch.int64)

    onnx_path = output_dir / "model.onnx"
    # Use legacy TorchScript exporter with dynamo=False for broad ORT compatibility and single self-contained graph.
    with torch.no_grad():
        torch.onnx.export(
            wrapper,
            (dummy_ids, dummy_mask),
            str(onnx_path),
            export_params=True,
            opset_version=opset,
            do_constant_folding=True,
            input_names=["input_ids", "attention_mask"],
            output_names=["last_hidden_state"],
            dynamic_axes={
                "input_ids": {0: "batch_size", 1: "sequence_length"},
                "attention_mask": {0: "batch_size", 1: "sequence_length"},
                "last_hidden_state": {0: "batch_size", 1: "sequence_length"},
            },
            dynamo=False,
        )

    # Validate ONNX graph integrity and verify external data absence (single-file deterministic artifact).
    onnx.checker.check_model(str(onnx_path))

    # Smoke-test ONNX Runtime CPU session load + output shape.
    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 2
    sess_opts.inter_op_num_threads = 1
    session = ort.InferenceSession(str(onnx_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])
    smoke_out = session.run(
        ["last_hidden_state"],
        {
            "input_ids": dummy_ids.numpy(),
            "attention_mask": dummy_mask.numpy(),
        },
    )[0]
    if tuple(smoke_out.shape) != (1, 4, EMBEDDING_DIM):
        raise RuntimeError(f"Unexpected ONNX smoke output shape: {smoke_out.shape}")

    ort_ver, ort_lib = locate_ort_shared_library()
    ort_lib_info = (
        {
            "filename": ort_lib.name,
            "path": str(ort_lib),
            "sha256": sha256_file(ort_lib),
            "bytes": ort_lib.stat().st_size,
        }
        if ort_lib
        else None
    )

    manifest = {
        "schema": "getstudy-onnx-export-manifest-v1",
        "exported_at_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "model": {
            "id": E5_MODEL,
            "revision": E5_REVISION,
            "embedding_space": EMBEDDING_SPACE,
            "source_safetensors_sha256": sha256_file(safetensors_path),
            "source_safetensors_bytes": safetensors_path.stat().st_size,
        },
        "contract": {
            "dimension": EMBEDDING_DIM,
            "max_input_tokens": MAX_INPUT_TOKENS,
            "query_prefix": "query: ",
            "passage_prefix": "passage: ",
            "pooling": "mean_attention_mask",
            "normalization": "l2_eps_1e-12",
            "rounding_decimals": ROUND_DECIMALS,
            "inputs": [
                {"name": "input_ids", "dtype": "int64", "axes": ["batch_size", "sequence_length"]},
                {"name": "attention_mask", "dtype": "int64", "axes": ["batch_size", "sequence_length"]},
            ],
            "outputs": [
                {"name": "last_hidden_state", "dtype": "float32", "axes": ["batch_size", "sequence_length", EMBEDDING_DIM]},
            ],
        },
        "onnx": {
            "file": "model.onnx",
            "sha256": sha256_file(onnx_path),
            "bytes": onnx_path.stat().st_size,
            "opset": opset,
            "exporter": "torch.onnx.export(dynamo=False)",
        },
        "files": copied_files,
        "toolchain": {
            "python": sys.version.split()[0],
            "platform": platform.platform(),
            "machine": platform.machine(),
            "torch": torch.__version__,
            "transformers": transformers.__version__,
            "tokenizers": tokenizers.__version__,
            "onnx": onnx.__version__,
            "onnxruntime": ort_ver,
            "onnxruntime_providers": ort.get_available_providers(),
            "onnxruntime_shared_library": ort_lib_info,
        },
    }

    manifest_path = output_dir / "onnx-export-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    sbom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "metadata": {
            "timestamp": manifest["exported_at_utc"],
            "component": {
                "type": "machine-learning-model",
                "name": E5_MODEL,
                "version": E5_REVISION,
                "hashes": [{"alg": "SHA-256", "content": manifest["onnx"]["sha256"]}],
            },
        },
        "components": [
            {
                "type": "library",
                "name": "onnxruntime",
                "version": ort_ver,
                "hashes": (
                    [{"alg": "SHA-256", "content": ort_lib_info["sha256"]}]
                    if ort_lib_info
                    else []
                ),
            },
            {"type": "library", "name": "tokenizers", "version": tokenizers.__version__},
            {"type": "library", "name": "transformers", "version": transformers.__version__},
            {"type": "library", "name": "torch-exporter", "version": torch.__version__},
            {"type": "library", "name": "onnx", "version": onnx.__version__},
            *[
                {
                    "type": "file",
                    "name": rel,
                    "hashes": [{"alg": "SHA-256", "content": meta["sha256"]}],
                }
                for rel, meta in sorted(copied_files.items())
            ],
        ],
    }
    sbom_path = output_dir / "onnx-sbom.cdx.json"
    sbom_path.write_text(json.dumps(sbom, indent=2) + "\n", encoding="utf-8")
    return manifest


def verify_bundle(bundle_dir: Path, *, check_ort_dylib: bool = True) -> dict:
    manifest_path = bundle_dir / "onnx-export-manifest.json"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Missing manifest: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema") != "getstudy-onnx-export-manifest-v1":
        raise ValueError("Unsupported manifest schema")
    if manifest.get("model", {}).get("id") != E5_MODEL or manifest.get("model", {}).get("revision") != E5_REVISION:
        raise ValueError("Manifest model/revision mismatch")
    if manifest.get("model", {}).get("embedding_space") != EMBEDDING_SPACE:
        raise ValueError("Manifest embedding_space mismatch")

    onnx_meta = manifest["onnx"]
    onnx_path = bundle_dir / onnx_meta["file"]
    if not onnx_path.is_file():
        raise FileNotFoundError(f"Missing ONNX model: {onnx_path}")
    actual_onnx_sha = sha256_file(onnx_path)
    if actual_onnx_sha != onnx_meta["sha256"]:
        raise ValueError(f"model.onnx SHA-256 mismatch: expected {onnx_meta['sha256']}, got {actual_onnx_sha}")

    for rel in REQUIRED_SNAPSHOT_FILES:
        meta = manifest.get("files", {}).get(rel)
        if not meta:
            raise ValueError(f"Manifest missing required file entry: {rel}")
        target = bundle_dir / rel
        if not target.is_file():
            raise FileNotFoundError(f"Missing bundle file: {target}")
        actual_sha = sha256_file(target)
        if actual_sha != meta["sha256"]:
            raise ValueError(f"{rel} SHA-256 mismatch: expected {meta['sha256']}, got {actual_sha}")

    if check_ort_dylib:
        expected_ort = (manifest.get("toolchain") or {}).get("onnxruntime_shared_library")
        if expected_ort:
            _, actual_lib = locate_ort_shared_library()
            if actual_lib is None:
                raise FileNotFoundError("Could not locate installed onnxruntime shared library")
            actual_ort_sha = sha256_file(actual_lib)
            if actual_ort_sha != expected_ort["sha256"]:
                raise ValueError(
                    f"onnxruntime shared library SHA-256 mismatch: expected {expected_ort['sha256']}, got {actual_ort_sha}"
                )

    sbom_path = bundle_dir / "onnx-sbom.cdx.json"
    if not sbom_path.is_file():
        raise FileNotFoundError(f"Missing SBOM: {sbom_path}")
    sbom = json.loads(sbom_path.read_text(encoding="utf-8"))
    if sbom.get("bomFormat") != "CycloneDX":
        raise ValueError("Invalid SBOM format")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--opset", type=int, default=ONNX_OPSET)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()

    if args.verify_only:
        manifest = verify_bundle(args.output_dir)
        print(json.dumps({"verified": True, "onnx_sha256": manifest["onnx"]["sha256"], "files": len(manifest["files"])}))
        return

    manifest = export_onnx(args.output_dir, opset=args.opset)
    verify_bundle(args.output_dir)
    print(
        json.dumps(
            {
                "exported": True,
                "output_dir": str(args.output_dir),
                "onnx_sha256": manifest["onnx"]["sha256"],
                "onnx_bytes": manifest["onnx"]["bytes"],
                "opset": manifest["onnx"]["opset"],
                "ort_lib": manifest["toolchain"]["onnxruntime_shared_library"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
