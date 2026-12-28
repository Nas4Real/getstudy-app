"""Option 1B immutable ONNX release artifact packager and fail-closed pinned-digest verifier.

Security contract:
  - Packaging verifies `onnx-export-manifest.json`, tokenizer/pooling files, SBOM, and
    (optionally) ONNX Runtime shared library SHA-256 before writing a deterministic `.tar.gz`.
  - Extraction independently verifies the caller-pinned `expected_artifact_sha256` BEFORE
    reading or writing any archive member (never trusting only the manifest inside the tarball).
  - Archive extraction enforces a strict allowlist of relative file paths, rejects path
    traversal, absolute paths, symlinks, hardlinks, device nodes, duplicate entries, and
    aggregate byte sizes above `MAX_ARCHIVE_UNCOMPRESSED_BYTES`.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import re
import tarfile
from pathlib import Path, PurePosixPath

from export_e5_onnx import REQUIRED_SNAPSHOT_FILES, sha256_file, verify_bundle

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024  # 512 MiB hard ceiling (e5-small is ~450 MiB)

ALLOWED_ARCHIVE_FILES: frozenset[str] = frozenset(
    {
        "model.onnx",
        "onnx-export-manifest.json",
        "onnx-sbom.cdx.json",
        *REQUIRED_SNAPSHOT_FILES,
    }
)


def _normalize_member_path(raw_name: str) -> str:
    if not raw_name or "\x00" in raw_name or "\\" in raw_name:
        raise ValueError(f"Unsafe archive member path: {raw_name!r}")
    normalized = raw_name.removeprefix("./")
    if not normalized or normalized.startswith("/") or normalized.endswith("/"):
        raise ValueError(f"Unsafe archive member path: {raw_name!r}")
    raw_parts = normalized.split("/")
    if any(part in ("", ".", "..") for part in raw_parts):
        raise ValueError(f"Unsafe archive member path: {raw_name!r}")
    posix = PurePosixPath(*raw_parts)
    if posix.is_absolute() or not posix.parts:
        raise ValueError(f"Unsafe archive member path: {raw_name!r}")
    return posix.as_posix()


def package_bundle(
    bundle_dir: Path,
    output_tar_gz: Path,
    *,
    check_ort_dylib: bool = True,
) -> dict:
    """Verify an exported ONNX bundle and pack it into a reproducible deterministic .tar.gz."""
    manifest = verify_bundle(bundle_dir, check_ort_dylib=check_ort_dylib)
    output_tar_gz.parent.mkdir(parents=True, exist_ok=True)

    tar_buf = io.BytesIO()
    with tarfile.open(fileobj=tar_buf, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for rel in sorted(ALLOWED_ARCHIVE_FILES):
            src = bundle_dir / rel
            if not src.is_file() or src.is_symlink():
                raise FileNotFoundError(f"Expected regular bundle file missing: {src}")
            data = src.read_bytes()
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            info.mtime = 0
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            info.mode = 0o444
            tf.addfile(info, io.BytesIO(data))

    gz_buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=gz_buf, compresslevel=6, mtime=0) as gz:
        gz.write(tar_buf.getvalue())
    archive_bytes = gz_buf.getvalue()
    output_tar_gz.write_bytes(archive_bytes)

    artifact_sha256 = hashlib.sha256(archive_bytes).hexdigest()
    sha_sidecar = output_tar_gz.with_name(output_tar_gz.name + ".sha256")
    sha_sidecar.write_text(f"{artifact_sha256}  {output_tar_gz.name}\n", encoding="utf-8")

    return {
        "schema": "getstudy-onnx-artifact-metadata-v1",
        "artifact_file": output_tar_gz.name,
        "artifact_sha256": artifact_sha256,
        "artifact_bytes": len(archive_bytes),
        "model_id": manifest["model"]["id"],
        "model_revision": manifest["model"]["revision"],
        "embedding_space": manifest["model"]["embedding_space"],
        "model_onnx_sha256": manifest["onnx"]["sha256"],
        "toolchain": manifest.get("toolchain") or {},
    }


def extract_and_verify_artifact(
    tar_gz_path: Path,
    dest_dir: Path,
    *,
    expected_artifact_sha256: str,
    check_ort_dylib: bool = True,
) -> dict:
    """Independently verify pinned artifact SHA-256, safely extract allowlisted files, and verify bundle."""
    expected = expected_artifact_sha256.strip().lower()
    if not _SHA256_HEX_RE.match(expected):
        raise ValueError("expected_artifact_sha256 must be a 64-character lowercase hex SHA-256 digest")
    if not tar_gz_path.is_file():
        raise FileNotFoundError(f"Artifact archive not found: {tar_gz_path}")

    actual_sha256 = sha256_file(tar_gz_path)
    if actual_sha256 != expected:
        raise ValueError(
            f"Artifact SHA-256 mismatch: expected {expected}, got {actual_sha256}"
        )

    # First pass: validate EVERY archive member BEFORE creating destination directories or writing bytes.
    seen_members: set[str] = set()
    total_bytes = 0
    with tarfile.open(tar_gz_path, mode="r:gz") as tf:
        members = tf.getmembers()
        for member in members:
            rel = _normalize_member_path(member.name)
            if not member.isfile():
                raise ValueError(f"Unsupported archive member type for {rel!r}")
            if rel not in ALLOWED_ARCHIVE_FILES:
                raise ValueError(f"Unexpected archive member: {rel!r}")
            if rel in seen_members:
                raise ValueError(f"Duplicate archive member: {rel!r}")
            if member.size < 0:
                raise ValueError(f"Invalid member size for {rel!r}")
            total_bytes += member.size
            if total_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES:
                raise ValueError("Artifact exceeds MAX_ARCHIVE_UNCOMPRESSED_BYTES")
            seen_members.add(rel)

        missing = ALLOWED_ARCHIVE_FILES - seen_members
        if missing:
            raise ValueError(f"Artifact missing required bundle members: {sorted(missing)}")

        dest_resolved = dest_dir.resolve()
        dest_resolved.mkdir(parents=True, exist_ok=True)
        for member in members:
            rel = _normalize_member_path(member.name)
            target = (dest_resolved / rel).resolve()
            if dest_resolved not in target.parents:
                raise ValueError(f"Resolved member escapes destination directory: {rel!r}")
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = tf.extractfile(member)
            if extracted is None:
                raise ValueError(f"Failed to read archive member: {rel!r}")
            with extracted, target.open("wb") as out_fh:
                while True:
                    chunk = extracted.read(1024 * 1024)
                    if not chunk:
                        break
                    out_fh.write(chunk)

    return verify_bundle(dest_dir, check_ort_dylib=check_ort_dylib)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    pack = sub.add_parser("package", help="Verify bundle and package reproducible .tar.gz + .sha256")
    pack.add_argument("--bundle-dir", required=True, type=Path)
    pack.add_argument("--output", required=True, type=Path)
    pack.add_argument("--metadata-out", type=Path, default=None)
    pack.add_argument("--skip-ort-dylib-check", action="store_true")

    extract = sub.add_parser("extract", help="Verify pinned SHA-256, safely extract, and verify bundle")
    extract.add_argument("--artifact", required=True, type=Path)
    extract.add_argument("--dest-dir", required=True, type=Path)
    extract.add_argument("--expected-sha256", required=True)
    extract.add_argument("--skip-ort-dylib-check", action="store_true")

    args = parser.parse_args()
    if args.command == "package":
        meta = package_bundle(
            args.bundle_dir,
            args.output,
            check_ort_dylib=not args.skip_ort_dylib_check,
        )
        if args.metadata_out is not None:
            args.metadata_out.parent.mkdir(parents=True, exist_ok=True)
            args.metadata_out.write_text(json.dumps(meta, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(json.dumps(meta, indent=2, sort_keys=True))
    else:
        manifest = extract_and_verify_artifact(
            args.artifact,
            args.dest_dir,
            expected_artifact_sha256=args.expected_sha256,
            check_ort_dylib=not args.skip_ort_dylib_check,
        )
        print(
            json.dumps(
                {
                    "verified": True,
                    "model_revision": manifest["model"]["revision"],
                    "onnx_sha256": manifest["onnx"]["sha256"],
                },
                indent=2,
            )
        )


if __name__ == "__main__":
    main()
