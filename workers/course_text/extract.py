"""Read one fixture PDF on stdin. Run in a disposable, resource-limited process."""

import hashlib
import io
import json
import logging
import re
import sys
import warnings

import pypdf
from pypdf import filters
from pypdf.generic import ArrayObject, DictionaryObject, IndirectObject, StreamObject


MAX_BYTES = 5 * 1024 * 1024
MAX_PAGES = 100
MAX_PAGE_CHARS = 100_000
MAX_CHARS = 500_000
MAX_STREAM_BYTES = 4 * 1024 * 1024
MAX_DECODED_BYTES = 12 * 1024 * 1024
UNSAFE_KEYS = {
    "/OpenAction", "/AA", "/JS", "/JavaScript", "/Launch", "/RichMedia",
    "/AcroForm", "/XFA", "/EmbeddedFiles", "/EF", "/Annots", "/URI",
    "/XRefStm", "/Prev", "/Encrypt",
}
UNSUPPORTED_TEXT = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff\ufffd]")


def validate_stream(stream: StreamObject) -> int:
    # Accept only the small subset of stream encodings used by the fixtures.
    filters_used = stream.get("/Filter", [])
    if not isinstance(filters_used, list):
        filters_used = [filters_used]
    if filters_used not in ([], ["/FlateDecode"], ["/ASCII85Decode", "/FlateDecode"]):
        raise ValueError
    if "/F" in stream or stream.get("/Subtype") == "/Form":
        raise ValueError
    size = len(stream.get_data())
    if size > MAX_STREAM_BYTES:
        raise ValueError
    return size


def validate_objects(reader: pypdf.PdfReader) -> None:
    pending = [reader.trailer]
    seen = set()
    expanded = 0
    examined = 0
    while pending:
        examined += 1
        if examined + len(pending) > 50_000:
            raise ValueError
        obj = pending.pop()
        if isinstance(obj, IndirectObject):
            ref = (obj.idnum, obj.generation)
            if ref in seen:
                continue
            seen.add(ref)
            obj = obj.get_object()
        if isinstance(obj, DictionaryObject):
            if UNSAFE_KEYS.intersection(obj):
                raise ValueError
            if isinstance(obj, StreamObject):
                expanded += validate_stream(obj)
                if expanded > MAX_DECODED_BYTES:
                    raise ValueError
            pending.extend(obj.values())
        elif isinstance(obj, ArrayObject):
            pending.extend(obj)


def read_page(page) -> tuple[str, bool]:
    hidden = False

    def check_render_mode(operator, operands, _matrix, _text_matrix):
        nonlocal hidden
        # PDF text modes 3 and 7 paint no glyphs. Scans can use these for OCR.
        if operator == b"Tr" and operands[0] in (3, 7):
            hidden = True

    text = page.extract_text(visitor_operand_before=check_render_mode)
    return text, hidden


def extract(data: bytes) -> dict:
    if len(data) > MAX_BYTES or not re.match(rb"%PDF-1\.[0-7][\r\n]", data):
        raise ValueError
    # Restrict this local profile to classic cross-reference tables.
    end = re.search(rb"\bstartxref\s+([0-9]{1,10})\s+%%EOF\s*\Z", data)
    if not end or not data.startswith(b"xref", int(end[1])):
        raise ValueError
    reader = pypdf.PdfReader(io.BytesIO(data), strict=True)
    if reader.is_encrypted:
        raise ValueError
    validate_objects(reader)
    if not 1 <= len(reader.pages) <= MAX_PAGES:
        raise ValueError

    labels = reader.page_labels if "/PageLabels" in reader.root_object else None
    pages = []
    total = 0
    for number, page in enumerate(reader.pages, 1):
        label = labels[number - 1] if labels else None
        if label and (len(label) > 128 or UNSUPPORTED_TEXT.search(label)):
            raise ValueError
        text, hidden = read_page(page)
        total += len(text)
        if len(text) > MAX_PAGE_CHARS or total > MAX_CHARS:
            raise ValueError
        # Never publish an uncertain decoding as a quotable canonical span.
        if hidden or not text.strip() or UNSUPPORTED_TEXT.search(text):
            text = ""
        pages.append({
            "page": number,
            "label": label,
            "text": text,
            "quality": "native" if text else "unsupported",
        })
    return {
        "parser": f"pypdf-{pypdf.__version__}-native-v1",
        "sha256": hashlib.sha256(data).hexdigest(),
        "pages": pages,
    }


def main() -> int:
    # Library diagnostics can include parts of private input. Fail as one unit.
    logging.disable(logging.CRITICAL)
    warnings.simplefilter("error")
    filters.ZLIB_MAX_OUTPUT_LENGTH = MAX_STREAM_BYTES
    try:
        result = extract(sys.stdin.buffer.read(MAX_BYTES + 1))
        payload = json.dumps(result, ensure_ascii=False).encode("utf-8")
    except Exception:
        sys.stderr.write("pdf_rejected\n")
        return 1
    sys.stdout.buffer.write(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
