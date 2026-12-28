"""CI helper for Option 1B ONNX artifact generation: pinned HF download, PyTorch parity & PyTorch-free smoke test."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

from embedding_constants import E5_MODEL, E5_REVISION, EMBEDDING_DIM
from export_e5_onnx import REQUIRED_SNAPSHOT_FILES, find_hf_snapshot_dir


def download_pinned() -> None:
    from huggingface_hub import snapshot_download

    snapshot_download(
        repo_id=E5_MODEL,
        revision=E5_REVISION,
        allow_patterns=[
            "model.safetensors",
            *REQUIRED_SNAPSHOT_FILES,
        ],
    )
    snap = find_hf_snapshot_dir(E5_MODEL, E5_REVISION)
    print(json.dumps({"downloaded": True, "snapshot": str(snap), "revision": E5_REVISION}))


def verify_parity(bundle_dir: Path, holdout_path: Path, *, min_cosine: float = 0.9995, min_recall_at_3: float = 0.90) -> dict:
    import numpy as np
    import torch
    import transformers
    import embedding_server_v2

    holdout = json.loads(holdout_path.read_text(encoding="utf-8"))
    passages = holdout["passages"]
    queries = holdout["queries"]

    onnx_backend = embedding_server_v2.OnnxBackend(bundle_dir, threads=1)
    q_onnx, _ = onnx_backend.encode_queries([q["text"] for q in queries])
    p_onnx, _ = onnx_backend.encode_passages([p["text"] for p in passages])

    snap = find_hf_snapshot_dir(E5_MODEL, E5_REVISION)
    tok = transformers.AutoTokenizer.from_pretrained(str(snap), local_files_only=True, trust_remote_code=False)
    pt_model = transformers.AutoModel.from_pretrained(str(snap), local_files_only=True, trust_remote_code=False)
    pt_model.eval()

    def pt_encode(texts: list[str], prefix: str):
        enc = tok([prefix + t for t in texts], padding=True, truncation=True, max_length=512, return_tensors="pt")
        with torch.no_grad():
            out = pt_model(**enc).last_hidden_state
        mask = enc["attention_mask"].unsqueeze(-1).float()
        pooled = (out * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-9)
        normed = torch.nn.functional.normalize(pooled, p=2, dim=1)
        return normed.cpu().numpy()

    q_pt = pt_encode([q["text"] for q in queries], "query: ")
    p_pt = pt_encode([p["text"] for p in passages], "passage: ")

    q_cos = np.sum(np.asarray(q_onnx) * q_pt, axis=1)
    p_cos = np.sum(np.asarray(p_onnx) * p_pt, axis=1)
    observed_min_cos = float(min(q_cos.min(), p_cos.min()))
    if observed_min_cos < min_cosine:
        raise RuntimeError(f"PyTorch vs ONNX cosine parity below threshold: {observed_min_cos:.6f} < {min_cosine}")

    id_to_idx = {p["id"]: i for i, p in enumerate(passages)}
    sims = np.asarray(q_onnx) @ np.asarray(p_onnx).T
    hits_at_3 = sum(
        1 for qi, q in enumerate(queries) if id_to_idx[q["expected_id"]] in np.argsort(-sims[qi])[:3]
    )
    recall_at_3 = hits_at_3 / len(queries)
    if recall_at_3 < min_recall_at_3:
        raise RuntimeError(f"Multilingual holdout Recall@3 regressed: {recall_at_3:.4f} < {min_recall_at_3}")

    result = {
        "parity_ok": True,
        "min_cosine_parity": round(observed_min_cos, 6),
        "holdout_recall_at_3": round(recall_at_3, 4),
        "queries": len(queries),
        "passages": len(passages),
    }
    print(json.dumps(result))
    return result


def smoke_onnx(bundle_dir: Path) -> dict:
    import embedding_server_v2

    backend = embedding_server_v2.OnnxBackend(bundle_dir, threads=1)
    vecs, trunc = backend.encode_queries(["Dérivée et variations d'une fonction"])
    if len(vecs) != 1 or len(vecs[0]) != EMBEDDING_DIM or trunc != [False]:
        raise RuntimeError("Unexpected ONNX smoke output shape or truncation")
    norm = math.sqrt(sum(v * v for v in vecs[0]))
    if not (0.99 <= norm <= 1.01):
        raise RuntimeError(f"Unexpected ONNX vector L2 norm: {norm}")
    result = {"smoke_ok": True, "dim": len(vecs[0]), "norm": round(norm, 6)}
    print(json.dumps(result))
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("download-pinned")
    p_par = sub.add_parser("verify-parity")
    p_par.add_argument("--bundle-dir", required=True, type=Path)
    p_par.add_argument("--holdout", required=True, type=Path)
    p_smoke = sub.add_parser("smoke-onnx")
    p_smoke.add_argument("--bundle-dir", required=True, type=Path)

    args = parser.parse_args()
    if args.command == "download-pinned":
        download_pinned()
    elif args.command == "verify-parity":
        verify_parity(args.bundle_dir, args.holdout)
    else:
        smoke_onnx(args.bundle_dir)


if __name__ == "__main__":
    main()
