"""Cross-check the generated French fixture only. No student document input."""

from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys


HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "scripts")]

from fixture import PAGES
from parser_sandbox import DockerDocumentParser


FIXTURE_SHA256 = "f6a532ac164de42ae1252ae353db4544d929a51c90846801d2773380830646b4"
IMAGE = "getstudy-pdf-indexer:latest"


def local_parser() -> DockerDocumentParser:
    # Use the sandbox's local daemon and resolve the tag once for both calls.
    sandbox = DockerDocumentParser(IMAGE)
    image_id = subprocess.check_output(
        [*sandbox.docker, "image", "inspect", "--format", "{{.Id}}", IMAGE],
        env=sandbox.env, timeout=5, stderr=subprocess.DEVNULL,
    ).decode("ascii").strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id):
        raise ValueError
    return DockerDocumentParser(image_id, timeout=15)


def checked_pages(rows: list[dict]) -> list[str]:
    if len(rows) != len(PAGES):
        raise ValueError
    pages = []
    for index, (row, lines) in enumerate(zip(rows, PAGES, strict=True), start=1):
        if (
            row["page_number"] != index
            or row["passage_number"] != 1
            or row.get("extraction_method", "embedded_text") != "embedded_text"
            or row["passage"] != "\n".join(lines)
        ):
            raise ValueError
        pages.append(row["passage"])
    return pages


def verify(data: bytes) -> dict:
    if sha256(data).hexdigest() != FIXTURE_SHA256:
        raise ValueError
    # The installed image predates the page geometry helpers. Check the current
    # working tree's native path too, exclusively on the digest-pinned fixture.
    from extract_document import extract_passages

    parser = local_parser()
    version = parser.execute(
        b"", "-c", ["import pypdfium2; print(pypdfium2.PDFIUM_INFO)"]
    ).decode("ascii").strip()
    if not re.fullmatch(r"\d+(?:\.\d+){3}", version):
        raise ValueError
    pages = checked_pages(parser(data))
    geometry = []
    if checked_pages(extract_passages(data, geometry=geometry)) != pages:
        raise ValueError
    return {"parser": f"pdfium-{version}", "pages": pages, "geometry": geometry}


if __name__ == "__main__":
    try:
        result = verify(sys.stdin.buffer.read(64 * 1024 + 1))
    except Exception:
        sys.stderr.write("verification_failed\n")
        sys.exit(1)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
