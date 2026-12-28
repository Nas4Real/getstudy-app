import base64
import functools
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
import zlib
from collections import Counter
from contextlib import closing
from itertools import islice

import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError


from document_types import (
    COORDINATE_SYSTEM,
    IMAGE_FORMATS,
    MAX_FILE_BYTES,
    MAX_IMAGE_PIXELS,
    MAX_PAGES,
    MAX_PASSAGES,
    MAX_PDF_DECOMPRESSED_BYTES,
    MAX_PDF_STREAM_DECOMPRESSED_BYTES,
    MAX_TOTAL_PAGE_PIXELS,
    PARSER_REVISION,
    PASSAGE_CHARACTERS,
    PDF_MIME,
)


MAX_PAGE_CHARACTERS = 100_000
MAX_TOTAL_DOCUMENT_CHARACTERS = 5_000_000
OCR_MAX_EDGE = 3500
OCR_TIMEOUT_SECONDS = 20
MAX_LAYOUT_OBJECTS = 2000
MAX_FIGURE_CANDIDATES = 12
PUA_GLYPH_RE = re.compile(r"[\ue000-\uf8ff\ufffd\u25a1\u25af]")
CID_OR_CONTROL_RE = re.compile(r"(?:\(cid:\d+\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f])", re.IGNORECASE)
MOJIBAKE_MATH_RE = re.compile(r"(?:âˆ[‘««‚ˆ™šž]|Ã[©¨ª«®¯´»]|Â[·±×÷])")
DROPPED_OPERATOR_EQ_RE = re.compile(
    r"(?:(?<![A-Za-z0-9])[a-zA-Z][ \t]{3,}[a-zA-Z][ \t]*=|=[ \t]*[a-zA-Z0-9][ \t]{3,}[a-zA-Z0-9])"
)
BROKEN_FRACTION_STACK_RE = re.compile(r"(?:^|\n)[ \t]*[a-zA-Z0-9]{1,3}[ \t]*\n[ \t]*[—–_\-]{1,4}[ \t]*\n[ \t]*[a-zA-Z0-9]{1,3}[ \t]*(?:\n|$)")
DANGLING_MATH_OP_RE = re.compile(r"(?:[∫∑∏√∂∇]|(?<![=<>!])=)[ \t]*(?:\n|$)")
PDF_NAME_HEX_RE = re.compile(rb"#([0-9A-Fa-f]{2})")
PDF_FILTER_KEY_RE = re.compile(rb"/Filter\b")
PDF_SUPPORTED_CHAIN_FILTER_RE = re.compile(rb"/(FlateDecode|Fl|ASCII85Decode|A85|ASCIIHexDecode|AHx)\b")
PDF_INDIRECT_FILTER_RE = re.compile(rb"/Filter\s+(\d+)\s+(\d+)\s+R\b")
PDF_HIGH_RISK_FILTER_RE = re.compile(rb"/(?:JBIG2Decode|LZWDecode)\b")
PDF_OTHER_FILTER_RE = re.compile(rb"/(?:RunLengthDecode|RL|CCITTFaxDecode|CCF|DCTDecode|DCT|JPXDecode|Crypt)\b")
_PDF_ASCII_WS_TABLE = bytes.maketrans(b"", b"")
_PDF_ASCII_WS_BYTES = b" \t\n\r\x0c\x00"
MAX_FLATE_FILTER_CHAIN = 4
MAX_PDF_STREAMS = 2_000
MAX_HIGH_RISK_STREAM_BYTES = 1_048_576
MAX_STREAM_HEADER_LOOKBACK = 65_536
MAX_OCR_PAGES = 60
MAX_TOTAL_OCR_SECONDS = 75.0
MAX_OCR_CACHE_FILE_BYTES = 2_000_000
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
CAPTION_PATTERN = re.compile(
    r"^\s*((?:fig(?:ure)?\.?|graphique|graph|tableau|table|[ée]quation)\s+"
    r"[0-9]{1,4}(?:[.\-][0-9]{1,4}){0,2})(?:\s*$|\s*[:–—]|\s+-(?=\s))",
    re.IGNORECASE,
)
CAPTION_KINDS = {"graphique": "graph", "graph": "graph", "tableau": "table", "table": "table",
                 "équation": "equation", "equation": "equation"}


def split_passages(text):
    start = 0
    while start < len(text):
        end = min(start + PASSAGE_CHARACTERS, len(text))
        if end < len(text):
            midpoint = start + PASSAGE_CHARACTERS // 2
            boundary = max(text.rfind("\n", midpoint, end + 1), text.rfind(" ", midpoint, end + 1))
            if boundary != -1:
                end = boundary
        passage = text[start:end].strip()
        if passage:
            yield passage
        start = end


class OomKilledError(Exception):
    """Raised when a child OCR/parser process is killed by the Linux cgroup OOM killer (-9 / 137)."""


def normalize_image_orientation_upright(image_bytes):
    """Normalizes EXIF-rotated student photos to canonical upright PNG bytes inside the isolated container (X-c4340a3ec9)."""
    if not isinstance(image_bytes, (bytes, bytearray)) or len(image_bytes) == 0:
        raise ValueError("image_bytes must be non-empty bytes")
    if len(image_bytes) > MAX_FILE_BYTES:
        raise ValueError("image_bytes exceeds MAX_FILE_BYTES")
    with Image.open(io.BytesIO(image_bytes), formats=["JPEG", "PNG", "WEBP"]) as img:
        if img.width * img.height > MAX_IMAGE_PIXELS:
            raise ValueError(f"image exceeds {MAX_IMAGE_PIXELS}-pixel decompression safety limit")
        exif = img.getexif()
        original_orientation = int(exif.get(274, 1)) if exif else 1
        upright = ImageOps.exif_transpose(img)
        if upright.width * upright.height > MAX_IMAGE_PIXELS:
            raise ValueError(f"image exceeds {MAX_IMAGE_PIXELS}-pixel decompression safety limit")
        if upright.mode in ("RGBA", "LA") or (upright.mode == "P" and "transparency" in upright.info):
            rgba = upright.convert("RGBA")
            canvas = Image.new("RGBA", rgba.size, "white")
            canvas.alpha_composite(rgba)
            upright = canvas.convert("RGB")
        elif upright.mode not in ("RGB", "L"):
            upright = upright.convert("RGB")
        buf = io.BytesIO()
        upright.save(buf, format="PNG", optimize=False)
        out_bytes = buf.getvalue()
        width, height = upright.size
    return {
        "bytes": out_bytes,
        "sha256": hashlib.sha256(out_bytes).hexdigest(),
        "width": int(width),
        "height": int(height),
        "original_orientation": original_orientation,
        "orientation_normalized": original_orientation != 1,
        "coordinate_system": "top_left_rotated_normalized",
    }


@functools.lru_cache(maxsize=1)
def get_tesseract_version():
    try:
        res = subprocess.run(
            ["tesseract", "--version"],
            capture_output=True,
            timeout=5,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
        raw = (res.stdout or res.stderr or b"").decode("utf-8", errors="replace")
        first_line = next((line.strip() for line in raw.splitlines() if line.strip()), "")
        normalized = re.sub(r"[^A-Za-z0-9._-]+", "-", first_line).strip("-")[:64]
        return normalized or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def build_ocr_config_key(languages=None):
    langs = os.environ.get("GETSTUDY_OCR_LANGS", "eng+fra") if languages is None else languages
    if not re.fullmatch(r"[a-z]{3}(?:\+[a-z]{3}){0,4}", langs):
        raise RuntimeError("Invalid OCR language configuration")
    return f"{PARSER_REVISION}|langs={langs}|psm=3|edge={OCR_MAX_EDGE}|dpi=200|tess={get_tesseract_version()}"


def ocr_input_png_bytes(image):
    with io.BytesIO() as pixels:
        image.save(pixels, format="PNG")
        return pixels.getvalue()


def load_ocr_cache_file(path):
    with open(path, "rb") as handle:
        raw = handle.read(MAX_OCR_CACHE_FILE_BYTES + 1)
    if len(raw) > MAX_OCR_CACHE_FILE_BYTES:
        raise ValueError("OCR cache file exceeds size limit")
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict) or len(parsed) > MAX_OCR_PAGES:
        raise ValueError("Invalid OCR cache payload")
    validated = {}
    for key, val in parsed.items():
        if not isinstance(key, str) or not _SHA256_HEX_RE.match(key):
            raise ValueError("Invalid OCR cache key")
        if not isinstance(val, str) or len(val) > MAX_PAGE_CHARACTERS or "\x00" in val:
            raise ValueError("Invalid OCR cache text")
        validated[key] = val
    return validated


def recognize_text(image):
    languages = os.environ.get("GETSTUDY_OCR_LANGS", "eng+fra")
    if not re.fullmatch(r"[a-z]{3}(?:\+[a-z]{3}){0,4}", languages):
        raise RuntimeError("Invalid OCR language configuration")

    png_bytes = ocr_input_png_bytes(image)
    result = subprocess.run(
        ["tesseract", "stdin", "stdout", "-l", languages, "--psm", "3"],
        input=png_bytes,
        capture_output=True,
        timeout=OCR_TIMEOUT_SECONDS,
        env={**os.environ, "OMP_THREAD_LIMIT": "1"},
    )
    if result.returncode in (-9, 137):
        raise OomKilledError("Tesseract child process killed by cgroup OOM killer")
    if result.returncode != 0:
        raise RuntimeError("Tesseract could not recognize the page. Check the configured language data.")
    return result.stdout.decode("utf-8").strip()


def image_text(
    file_bytes,
    mime_type,
    geometry=None,
    profiles=None,
    *,
    source_sha256=None,
    ocr_cache=None,
    ocr_artifacts=None,
    ocr_probes=None,
):
    with Image.open(io.BytesIO(file_bytes), formats=[IMAGE_FORMATS[mime_type]]) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS:
            raise ValueError("Image exceeds the 20-megapixel OCR limit")
        with ImageOps.exif_transpose(source) as oriented, oriented.convert("RGBA") as image:
            width, height = image.width, image.height
            if geometry is not None:
                geometry.append({"page": 1, "width": width, "height": height, "rotation": 0, "regions": []})
            image.thumbnail((OCR_MAX_EDGE, OCR_MAX_EDGE))
            with Image.new("RGBA", image.size, "white") as background:
                background.alpha_composite(image)
                with background.convert("L") as gray:
                    if ocr_probes is not None:
                        input_sha = hashlib.sha256(ocr_input_png_bytes(gray)).hexdigest()
                        ocr_probes.append({"page": 1, "ocr_input_sha256": input_sha})
                        return ""
                    if ocr_cache is not None or ocr_artifacts is not None:
                        input_sha = hashlib.sha256(ocr_input_png_bytes(gray)).hexdigest()
                        if ocr_cache is not None and input_sha in ocr_cache:
                            recognized = ocr_cache[input_sha]
                        else:
                            recognized = recognize_text(gray)
                        if ocr_artifacts is not None:
                            clean_rec = recognized.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
                            is_empty = len(clean_rec.strip()) == 0
                            ocr_artifacts.append({
                                "page_number": 1,
                                "ocr_input_sha256": input_sha,
                                "is_empty": is_empty,
                                "ocr_text": "" if is_empty else clean_rec,
                            })
                    else:
                        recognized = recognize_text(gray)
            if profiles is not None:
                digest = source_sha256 or hashlib.sha256(file_bytes).hexdigest()
                profiles.append(
                    build_page_representation_metadata(
                        1,
                        source_sha256=digest,
                        text=recognized,
                        method="ocr",
                        width=width,
                        height=height,
                        rotation=0,
                        regions=[],
                        has_dominant_image_flag=True,
                    )
                )
            return recognized


def _strip_pdf_comments_and_strings(window):
    """Strip PDF line comments (%...) and balanced literal strings (...) so `(endobj)` or `% stream` cannot desync header inspection (F-4074c43751)."""
    out = bytearray()
    i = 0
    n = len(window)
    paren_depth = 0
    while i < n:
        ch = window[i]
        if paren_depth > 0:
            if ch == 92 and i + 1 < n:  # backslash escape inside literal string
                i += 2
                continue
            if ch == 40:  # '('
                paren_depth += 1
            elif ch == 41:  # ')'
                paren_depth -= 1
            i += 1
            continue
        if ch == 37:  # '%' comment until EOL
            nl = window.find(b"\n", i)
            cr = window.find(b"\r", i)
            if nl == -1 and cr == -1:
                break
            ends = [p for p in (nl, cr) if p != -1]
            i = min(ends) + 1
            out.append(32)
            continue
        if ch == 40:  # '('
            paren_depth = 1
            out.append(32)
            i += 1
            continue
        out.append(ch)
        i += 1
    return bytes(out)


def _extract_enclosing_stream_dict(file_bytes, stream_start, min_start=0):
    """Locate and canonicalize the enclosing object dictionary immediately preceding `stream`."""
    lookback = max(min_start, stream_start - MAX_STREAM_HEADER_LOOKBACK)
    window = _strip_pdf_comments_and_strings(file_bytes[lookback:stream_start])
    last_endobj = window.rfind(b"endobj")
    if last_endobj != -1:
        window = window[last_endobj + 6:]
    # Decode PDF Name hex escapes (e.g. /Fl#61teDecode -> /FlateDecode) before filter inspection.
    return PDF_NAME_HEX_RE.sub(lambda m: bytes([int(m.group(1), 16)]), window)


def _is_inside_pdf_comment(file_bytes, pos):
    """Return True if `pos` lies after an unescaped `%` on the same line."""
    line_start = max(file_bytes.rfind(b"\n", 0, pos), file_bytes.rfind(b"\r", 0, pos)) + 1
    return file_bytes.find(b"%", line_start, pos) != -1


def _decode_bounded_ascii85(raw_bytes, max_stream_bytes):
    """Bounded PDF 1.7 §7.4.3 ASCII85Decode pre-filter (blocks `z` 4x expansion bombs before allocation)."""
    eod = raw_bytes.find(b"~>")
    body = raw_bytes[:eod] if eod != -1 else raw_bytes
    cleaned = body.translate(_PDF_ASCII_WS_TABLE, _PDF_ASCII_WS_BYTES)
    if not cleaned:
        return b""
    z_count = cleaned.count(b"z")
    non_z_len = len(cleaned) - z_count
    # Exact PDF ASCII85 decoded length: each `z` -> 4 bytes; every 5 non-z chars -> 4 bytes (remainder r -> max(0, r-1)).
    rem = non_z_len % 5
    exact_len = z_count * 4 + (non_z_len // 5) * 4 + (rem - 1 if rem > 1 else 0)
    if exact_len > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
    try:
        out = base64.a85decode(cleaned, adobe=False)
    except ValueError:
        raise ValueError("PDF ASCII85Decode stream is corrupt") from None
    if len(out) > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
    return out


def _decode_bounded_asciihex(raw_bytes, max_stream_bytes):
    """Bounded PDF 1.7 §7.4.2 ASCIIHexDecode pre-filter."""
    eod = raw_bytes.find(b">")
    body = raw_bytes[:eod] if eod != -1 else raw_bytes
    cleaned = body.translate(_PDF_ASCII_WS_TABLE, _PDF_ASCII_WS_BYTES)
    if not cleaned:
        return b""
    if len(cleaned) % 2 == 1:
        cleaned += b"0"
    if (len(cleaned) // 2) > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
    try:
        out = bytes.fromhex(cleaned.decode("ascii"))
    except (UnicodeDecodeError, ValueError):
        raise ValueError("PDF ASCIIHexDecode stream is corrupt") from None
    if len(out) > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
    return out


def _decompress_bounded_flate(raw_bytes, max_stream_bytes):
    decompressor = zlib.decompressobj()
    out = decompressor.decompress(raw_bytes, max_stream_bytes + 1)
    if len(out) > max_stream_bytes or decompressor.unconsumed_tail:
        raise ValueError("PDF stream exceeds decompression safety limit")
    flushed = decompressor.flush(max_stream_bytes - len(out) + 1)
    combined = out + flushed
    if len(combined) > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
    if not decompressor.eof and len(combined) == 0:
        raise zlib.error("truncated zlib stream")
    return combined


def _resolve_indirect_filter_target(file_bytes, obj_num, gen_num):
    """Best-effort bounded lookup for indirect `/Filter <n> <g> R` object definitions."""
    marker = obj_num + b" " + gen_num + b" obj"
    pos = file_bytes.find(marker)
    if pos == -1:
        return b""
    end = file_bytes.find(b"endobj", pos, pos + 4096)
    snippet = file_bytes[pos : end if end != -1 else pos + 4096]
    return PDF_NAME_HEX_RE.sub(lambda m: bytes([int(m.group(1), 16)]), snippet)


def check_pdf_decompression_bounds(
    file_bytes,
    *,
    max_stream_bytes=MAX_PDF_STREAM_DECOMPRESSED_BYTES,
    max_total_bytes=MAX_PDF_DECOMPRESSED_BYTES,
):
    """Linear O(N) fail-closed check for single/multi-layer FlateDecode decompression bombs (F-2bbe031999, F-4074c43751)."""
    total_decompressed = 0
    stream_count = 0
    pos = 0
    prev_stream_end = 0
    total_len = len(file_bytes)
    while pos < total_len:
        idx = file_bytes.find(b"stream", pos)
        if idx == -1:
            break
        after = idx + 6
        if idx >= 3 and file_bytes[idx - 3 : idx] == b"end":
            pos = after
            continue
        if after < total_len and file_bytes[after : after + 2] == b"\r\n":
            data_start = after + 2
        elif after < total_len and file_bytes[after : after + 1] == b"\n":
            data_start = after + 1
        else:
            pos = after
            continue
        if _is_inside_pdf_comment(file_bytes, idx):
            pos = data_start
            continue
        stream_count += 1
        if stream_count > MAX_PDF_STREAMS:
            raise ValueError("PDF stream count exceeds safety limit")
        end_idx = file_bytes.find(b"endstream", data_start)
        if end_idx == -1:
            # No endstream remains anywhere in file -> stop immediately (prevents O(N^2) rescan).
            break
        pos = end_idx + 9

        header = _extract_enclosing_stream_dict(file_bytes, idx, min_start=prev_stream_end)
        prev_stream_end = pos
        if len(PDF_FILTER_KEY_RE.findall(header)) > 1:
            raise ValueError("PDF stream combines FlateDecode with an unsupported chained filter")
        filter_spec = header
        indirect_ref = PDF_INDIRECT_FILTER_RE.search(header)
        if indirect_ref is not None:
            resolved_target = _resolve_indirect_filter_target(
                file_bytes, indirect_ref.group(1), indirect_ref.group(2)
            )
            filter_spec = header + b" " + resolved_target
        raw_stream_unstripped = file_bytes[data_start:end_idx]
        if raw_stream_unstripped.endswith(b"\r\n"):
            raw_stream = raw_stream_unstripped[:-2]
        elif raw_stream_unstripped.endswith(b"\n") or raw_stream_unstripped.endswith(b"\r"):
            raw_stream = raw_stream_unstripped[:-1]
        else:
            raw_stream = raw_stream_unstripped
        if PDF_HIGH_RISK_FILTER_RE.search(filter_spec) and len(raw_stream) > MAX_HIGH_RISK_STREAM_BYTES:
            raise ValueError("PDF stream uses an oversized high-risk filter")
        ordered_filters = PDF_SUPPORTED_CHAIN_FILTER_RE.findall(filter_spec)
        flate_layers = sum(1 for tok in ordered_filters if tok in (b"FlateDecode", b"Fl"))
        if flate_layers == 0:
            continue
        if len(ordered_filters) > MAX_FLATE_FILTER_CHAIN:
            raise ValueError("PDF stream filter chain exceeds safety limit")
        if PDF_OTHER_FILTER_RE.search(filter_spec) or PDF_HIGH_RISK_FILTER_RE.search(filter_spec):
            raise ValueError("PDF stream combines FlateDecode with an unsupported chained filter")
        # ASCII85Decode/ASCIIHexDecode are permitted strictly as pre-Flate transport wrappers (never post-Flate).
        seen_flate = False
        for tok in ordered_filters:
            if tok in (b"FlateDecode", b"Fl"):
                seen_flate = True
            elif seen_flate:
                raise ValueError("PDF stream combines FlateDecode with an unsupported chained filter")
        if not raw_stream:
            continue

        def _apply_filters(seed_bytes):
            current = seed_bytes
            stream_decompressed = 0
            for tok in ordered_filters:
                if tok in (b"ASCII85Decode", b"A85"):
                    prev_len = len(current)
                    current = _decode_bounded_ascii85(current, max_stream_bytes)
                    if len(current) > prev_len:
                        stream_decompressed += len(current) - prev_len
                        if total_decompressed + stream_decompressed > max_total_bytes:
                            raise ValueError("PDF total decompressed size exceeds safety limit")
                elif tok in (b"ASCIIHexDecode", b"AHx"):
                    current = _decode_bounded_asciihex(current, max_stream_bytes)
                else:
                    current = _decompress_bounded_flate(current, max_stream_bytes)
                    stream_decompressed += len(current)
                    if total_decompressed + stream_decompressed > max_total_bytes:
                        raise ValueError("PDF total decompressed size exceeds safety limit")
            return stream_decompressed

        try:
            total_decompressed += _apply_filters(raw_stream)
        except zlib.error:
            # Legitimate no-EOL streams whose Adler-32 trailer ends in 0x0a/0x0d need the unstripped tail byte.
            if raw_stream_unstripped != raw_stream:
                try:
                    total_decompressed += _apply_filters(raw_stream_unstripped)
                    continue
                except zlib.error:
                    pass
            raise ValueError("PDF FlateDecode stream is corrupt or uses an unsupported predictor/encryption") from None


def classify_text_math_quality(text, *, method="embedded_text", has_dominant_image_flag=False):
    """Classify extracted page text reliability without masking math-glyph corruption."""
    if method == "ocr":
        return {"quality_state": "scan_ocr", "signals": ["ocr_fallback"]}
    raw = text or ""
    normalized_lines = raw.replace("\r\n", "\n").replace("\r", "\n")
    stripped = normalized_lines.strip()
    if not stripped:
        return {"quality_state": "empty", "signals": ["empty_text"]}

    signals = []
    if PUA_GLYPH_RE.search(stripped):
        signals.append("pua_or_replacement_glyphs")
    if CID_OR_CONTROL_RE.search(stripped):
        signals.append("cid_or_control_corruption")
    if MOJIBAKE_MATH_RE.search(stripped):
        signals.append("math_mojibake_encoding")
    if DROPPED_OPERATOR_EQ_RE.search(stripped):
        signals.append("dropped_math_operator_gap")
    if BROKEN_FRACTION_STACK_RE.search(stripped):
        signals.append("broken_fraction_alignment")
    if len(DANGLING_MATH_OP_RE.findall(stripped)) >= 2:
        signals.append("dangling_math_operators")
    if has_dominant_image_flag and sum(c.isalnum() for c in stripped) < 80:
        signals.append("low_text_dominant_image")

    if signals:
        return {"quality_state": "uncertain", "signals": signals}
    return {"quality_state": "reliable", "signals": []}


def build_page_representation_metadata(
    page_number,
    *,
    source_sha256,
    text,
    method,
    width,
    height,
    rotation,
    regions,
    has_dominant_image_flag=False,
):
    """Emit canonical V8.3 page representation metadata (F09/F10/T2.2)."""
    quality = classify_text_math_quality(
        text,
        method=method,
        has_dominant_image_flag=has_dominant_image_flag,
    )
    normalized_text = (text or "").replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    text_sha256 = hashlib.sha256(normalized_text.encode("utf-8")).hexdigest()
    digest_payload = json.dumps(
        {
            "page": page_number,
            "width": width,
            "height": height,
            "rotation": rotation,
            "coordinate_system": COORDINATE_SYSTEM,
            "parser_revision": PARSER_REVISION,
            "extraction_method": method,
            "quality_state": quality["quality_state"],
            "text_sha256": text_sha256,
            "regions": regions,
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("utf-8")
    page_digest = hashlib.sha256(digest_payload).hexdigest()
    return {
        "page": page_number,
        "representation_id": f"{source_sha256[:16]}:p{page_number}:{PARSER_REVISION}:{method}",
        "parser_revision": PARSER_REVISION,
        "coordinate_system": COORDINATE_SYSTEM,
        "extraction_method": method,
        "quality_state": quality["quality_state"],
        "quality_signals": quality["signals"],
        "page_digest": page_digest,
        "width": width,
        "height": height,
        "rotation": rotation,
        "regions": regions,
    }


def has_dominant_image(page):
    left, bottom, right, top = page.get_bbox()
    page_area = (right - left) * (top - bottom)
    # Match pdf_figure_regions traversal bounds (max_depth=1 + MAX_LAYOUT_OBJECTS cap; F-35d6047619).
    images = list(
        islice(
            page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE], max_depth=1),
            MAX_LAYOUT_OBJECTS + 1,
        )
    )
    if len(images) > MAX_LAYOUT_OBJECTS:
        return False
    for image in images:
        x0, y0, x1, y1 = image.get_bounds()
        width = max(0, min(right, x1) - max(left, x0))
        height = max(0, min(top, y1) - max(bottom, y0))
        if page_area > 0 and width * height >= page_area / 2:
            return True
    return False


def rotate_bounds(bounds, rotation):
    """Rotate a normalized top-left rectangle clockwise around the page."""
    x0, y0, x1, y1 = bounds
    if rotation == 90:
        return 1 - y1, x0, 1 - y0, x1
    if rotation == 180:
        return 1 - x1, 1 - y1, 1 - x0, 1 - y0
    if rotation == 270:
        return y0, 1 - x1, y1, 1 - x0
    return bounds


def caption_label(text_page, bounds, page_box, rotation):
    x0, _, x1, y1 = bounds
    if y1 >= 0.99:
        return None
    left, bottom, right, top = page_box
    width, height = right - left, top - bottom
    label = None
    # A narrow band locates the caption. The full band rules out prose that
    # only looks like a caption after its opening or trailing words are cut.
    for start, end in ((x0, x1), (0, 1)):
        band = start, y1, end, min(1, y1 + 0.045)
        bx0, by0, bx1, by1 = rotate_bounds(band, (-rotation) % 360)
        text = text_page.get_text_bounded(
            left + bx0 * width, top - by1 * height, left + bx1 * width, top - by0 * height, errors="replace",
        )
        line = next((line for line in text.splitlines() if line.strip()), "")
        match = CAPTION_PATTERN.match(line)
        if not match:
            return None
        matched = " ".join(match[1].split())
        if label and label != matched:
            return None
        label = matched
    return label


def covered_page_area(rectangles):
    """Measure the union of the rectangles by merging spans in each vertical strip."""
    edges = sorted({edge for x0, _, x1, _ in rectangles for edge in (x0, x1)})
    area = 0
    for left, right in zip(edges, edges[1:]):
        spans = sorted((y0, y1) for x0, y0, x1, y1 in rectangles if x0 <= left and x1 >= right)
        end = 0
        for start, stop in spans:
            area += (right - left) * max(0, stop - max(start, end))
            end = max(end, stop)
    return area


def pdf_figure_regions(page, text_page, rotation):
    """Locate substantial embedded images and use explicit nearby caption labels."""
    page_box = page.get_bbox()
    left, bottom, right, top = page_box
    width, height = right - left, top - bottom
    if width <= 0 or height <= 0:
        return []

    candidates = set()
    # Top-level image bounds use page coordinates directly. Nested forms need
    # their own transforms. Dense image layouts may be tiled or decorative.
    for index, obj in enumerate(islice(page.get_objects(max_depth=1), MAX_LAYOUT_OBJECTS + 1)):
        if index == MAX_LAYOUT_OBJECTS:
            return []
        if obj.type != pdfium.raw.FPDF_PAGEOBJ_IMAGE:
            continue
        clip = pdfium.raw.FPDFPageObj_GetClipPath(obj)
        if clip and pdfium.raw.FPDFClipPath_CountPaths(clip) > 0:
            continue
        x0, y0, x1, y1 = obj.get_bounds()
        bounds = (max(0, (x0 - left) / width), max(0, (top - y1) / height),
                  min(1, (x1 - left) / width), min(1, (top - y0) / height))
        box_width, box_height = bounds[2] - bounds[0], bounds[3] - bounds[1]
        area = box_width * box_height
        if box_width < 0.04 or box_height < 0.04:
            continue
        if area >= 0.5:
            return []
        if area >= 0.012:
            candidates.add(rotate_bounds(bounds, rotation))
            if len(candidates) > MAX_FIGURE_CANDIDATES:
                return []

    if covered_page_area(candidates) >= 0.85:
        return []

    ordered = sorted(candidates, key=lambda rect: (rect[1], rect[0], rect[3], rect[2]))
    labels = [caption_label(text_page, bounds, page_box, rotation) for bounds in ordered]
    label_counts = Counter(label.casefold() for label in labels if label)
    regions = []
    for bounds, label in zip(ordered, labels):
        region = {"kind": "figure", **dict(zip(("x0", "y0", "x1", "y1"), bounds))}
        if label and label_counts[label.casefold()] == 1:
            region["label"] = label
            region["kind"] = CAPTION_KINDS.get(label.split()[0].casefold(), "figure")
        regions.append(region)
    return regions


def pdf_pages(
    file_bytes,
    geometry=None,
    profiles=None,
    *,
    source_sha256=None,
    ocr_cache=None,
    ocr_artifacts=None,
    ocr_probes=None,
):
    check_pdf_decompression_bounds(file_bytes)
    digest = source_sha256 or hashlib.sha256(file_bytes).hexdigest()
    total_chars = 0
    total_render_pixels = 0
    ocr_pages_used = 0
    ocr_elapsed_seconds = 0.0
    with pdfium.PdfDocument(file_bytes) as document:
        if len(document) > MAX_PAGES:
            raise ValueError("PDF exceeds the 500-page indexing limit")
        for index in range(len(document)):
            with closing(document[index]) as page, closing(page.get_textpage()) as text_page:
                page_chars = text_page.count_chars()
                if page_chars > MAX_PAGE_CHARACTERS:
                    raise ValueError("A PDF page exceeds the text indexing limit")
                total_chars += page_chars
                if total_chars > MAX_TOTAL_DOCUMENT_CHARACTERS:
                    raise ValueError("PDF exceeds the document text indexing limit")
                width, height = page.get_size()
                rotation = page.get_rotation()
                regions = []
                if geometry is not None or profiles is not None:
                    try:
                        regions = pdf_figure_regions(page, text_page, rotation)
                    except pdfium.PdfiumError:
                        # Layout is optional evidence. Keep searchable text when it is unavailable.
                        regions = []
                if geometry is not None:
                    geometry.append({"page": index + 1, "width": width, "height": height, "rotation": rotation,
                                     "regions": regions})
                text = text_page.get_text_bounded(errors="replace")
                embedded_count = sum(character.isalnum() for character in text)
                method = "embedded_text"
                dominant_img = False
                if embedded_count == 0:
                    has_visual_content = next(page.get_objects(), None) is not None
                    dominant_img = has_visual_content
                elif embedded_count < 80:
                    dominant_img = has_dominant_image(page)
                    has_visual_content = dominant_img
                else:
                    has_visual_content = False

                if has_visual_content:
                    ocr_pages_used += 1
                    if ocr_pages_used > MAX_OCR_PAGES:
                        raise ValueError("PDF exceeds the maximum OCR page limit")
                    if ocr_elapsed_seconds >= MAX_TOTAL_OCR_SECONDS:
                        raise ValueError("PDF exceeds the cumulative OCR time budget")
                    edge = max(width, height)
                    if edge <= 0:
                        raise ValueError("Invalid PDF page dimensions")
                    scale = min(200 / 72, OCR_MAX_EDGE / edge)
                    est_pixels = int(max(1, width * scale) * max(1, height * scale))
                    if est_pixels > MAX_IMAGE_PIXELS:
                        raise ValueError("Rendered PDF page exceeds the 20-megapixel OCR limit")
                    total_render_pixels += est_pixels
                    if total_render_pixels > MAX_TOTAL_PAGE_PIXELS:
                        raise ValueError("PDF exceeds cumulative rendered pixel limit")
                    with closing(page.render(scale=scale, grayscale=True)) as bitmap, bitmap.to_pil() as image:
                        if ocr_probes is not None:
                            input_sha = hashlib.sha256(ocr_input_png_bytes(image)).hexdigest()
                            ocr_probes.append({"page": index + 1, "ocr_input_sha256": input_sha})
                            recognized = ""
                        elif ocr_cache is not None or ocr_artifacts is not None:
                            input_sha = hashlib.sha256(ocr_input_png_bytes(image)).hexdigest()
                            if ocr_cache is not None and input_sha in ocr_cache:
                                recognized = ocr_cache[input_sha]
                            else:
                                ocr_started = time.monotonic()
                                recognized = recognize_text(image)
                                ocr_elapsed_seconds += max(0.0, time.monotonic() - ocr_started)
                            if ocr_artifacts is not None:
                                clean_rec = recognized.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
                                is_empty = len(clean_rec.strip()) == 0
                                ocr_artifacts.append({
                                    "page_number": index + 1,
                                    "ocr_input_sha256": input_sha,
                                    "is_empty": is_empty,
                                    "ocr_text": "" if is_empty else clean_rec,
                                })
                        else:
                            ocr_started = time.monotonic()
                            recognized = recognize_text(image)
                            ocr_elapsed_seconds += max(0.0, time.monotonic() - ocr_started)
                    if ocr_elapsed_seconds > MAX_TOTAL_OCR_SECONDS:
                        raise ValueError("PDF exceeds the cumulative OCR time budget")
                    if ocr_probes is None and sum(character.isalnum() for character in recognized) > embedded_count:
                        text, method = recognized, "ocr"
                if profiles is not None:
                    profiles.append(
                        build_page_representation_metadata(
                            index + 1,
                            source_sha256=digest,
                            text=text,
                            method=method,
                            width=width,
                            height=height,
                            rotation=rotation,
                            regions=regions,
                            has_dominant_image_flag=dominant_img,
                        )
                    )
                yield index + 1, text, method


def extract_passages(
    file_bytes,
    mime_type=PDF_MIME,
    *,
    geometry=None,
    profiles=None,
    ocr_cache=None,
    ocr_artifacts=None,
):
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("Document exceeds the upload size limit")

    source_sha256 = hashlib.sha256(file_bytes).hexdigest() if profiles is not None else None
    if mime_type == PDF_MIME:
        pages = pdf_pages(
            file_bytes,
            geometry,
            profiles,
            source_sha256=source_sha256,
            ocr_cache=ocr_cache,
            ocr_artifacts=ocr_artifacts,
        )
    elif mime_type in IMAGE_FORMATS:
        pages = [(
            1,
            image_text(
                file_bytes,
                mime_type,
                geometry,
                profiles,
                source_sha256=source_sha256,
                ocr_cache=ocr_cache,
                ocr_artifacts=ocr_artifacts,
            ),
            "ocr",
        )]
    else:
        raise ValueError("Document type is unsupported for indexing")

    passages = []
    for page_number, text, method in pages:
        text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
        for number, passage in enumerate(split_passages(text), start=1):
            if len(passages) >= MAX_PASSAGES:
                raise ValueError("Document exceeds the 1000-passage indexing limit")
            item = {"page_number": page_number, "passage_number": number, "passage": passage}
            if method == "ocr":
                item["extraction_method"] = method
            passages.append(item)
    if not passages:
        raise ValueError("Document contains no extractable text")
    return passages


def probe_ocr_or_extract(file_bytes, mime_type=PDF_MIME):
    """Single-pass probe: digital PDFs complete immediately without a second pass; scanned PDFs emit OCR input hashes."""
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("Document exceeds the upload size limit")
    geometry = []
    ocr_probes = []
    if mime_type == PDF_MIME:
        collected_pages = list(pdf_pages(file_bytes, geometry, None, ocr_probes=ocr_probes))
    elif mime_type in IMAGE_FORMATS:
        image_text(file_bytes, mime_type, geometry, None, ocr_probes=ocr_probes)
        collected_pages = []
    else:
        raise ValueError("Document type is unsupported for indexing")

    ocr_config_key = build_ocr_config_key()
    if ocr_probes:
        return {
            "mode": "needs_ocr",
            "ocr_config_key": ocr_config_key,
            "ocr_pages": ocr_probes,
        }

    passages = []
    for page_number, text, method in collected_pages:
        text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
        for number, passage in enumerate(split_passages(text), start=1):
            if len(passages) >= MAX_PASSAGES:
                raise ValueError("Document exceeds the 1000-passage indexing limit")
            item = {"page_number": page_number, "passage_number": number, "passage": passage}
            if method == "ocr":
                item["extraction_method"] = method
            passages.append(item)
    if not passages:
        raise ValueError("Document contains no extractable text")
    return {
        "mode": "complete",
        "passages": passages,
        "pages": geometry,
        "ocr_config_key": ocr_config_key,
        "ocr_artifacts": [],
    }


def main():
    try:
        document = sys.stdin.buffer.read(MAX_FILE_BYTES + 1)
        extra_args = sys.argv[2:]
        if "--ocr-probe" in extra_args:
            result = probe_ocr_or_extract(document, sys.argv[1])
            sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
            return 0

        geometry = [] if "--with-pages" in extra_args else None
        profiles = [] if "--with-profiles" in extra_args else None
        with_ocr_artifacts = "--with-ocr-artifacts" in extra_args
        ocr_artifacts = [] if with_ocr_artifacts else None
        ocr_cache = None
        if "--ocr-cache-file" in extra_args:
            idx = extra_args.index("--ocr-cache-file")
            if idx + 1 >= len(extra_args):
                raise ValueError("Missing path for --ocr-cache-file")
            ocr_cache = load_ocr_cache_file(extra_args[idx + 1])

        passages = extract_passages(
            document,
            sys.argv[1],
            geometry=geometry,
            profiles=profiles,
            ocr_cache=ocr_cache,
            ocr_artifacts=ocr_artifacts,
        )
    except OomKilledError as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 137
    except (ValueError, pdfium.PdfiumError, UnidentifiedImageError, Image.DecompressionBombError, subprocess.TimeoutExpired) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 2
    except (RuntimeError, OSError) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 1
    if geometry is None and profiles is None and not with_ocr_artifacts:
        result = passages
    else:
        result = {"passages": passages}
        if geometry is not None:
            result["pages"] = geometry
        if profiles is not None:
            result["profiles"] = profiles
        if with_ocr_artifacts:
            result["ocr_config_key"] = build_ocr_config_key()
            result["ocr_artifacts"] = ocr_artifacts
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
