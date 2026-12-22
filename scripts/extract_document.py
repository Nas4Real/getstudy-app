import hashlib
import io
import json
import os
import re
import subprocess
import sys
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
PDF_STREAM_RE = re.compile(rb"stream(?:\r\n|\n)(.*?)endstream", re.DOTALL)
PDF_NAME_HEX_RE = re.compile(rb"#([0-9A-Fa-f]{2})")
PDF_FLATE_TOKEN_RE = re.compile(rb"/(?:FlateDecode|Fl)\b")
PDF_INDIRECT_FILTER_RE = re.compile(rb"/Filter\s+(\d+)\s+(\d+)\s+R\b")
PDF_HIGH_RISK_FILTER_RE = re.compile(rb"/(?:JBIG2Decode|LZWDecode)\b")
MAX_FLATE_FILTER_CHAIN = 4
MAX_PDF_STREAMS = 2_000
MAX_HIGH_RISK_STREAM_BYTES = 1_048_576
MAX_STREAM_HEADER_LOOKBACK = 65_536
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


def recognize_text(image):
    languages = os.environ.get("GETSTUDY_OCR_LANGS", "eng+fra")
    if not re.fullmatch(r"[a-z]{3}(?:\+[a-z]{3}){0,4}", languages):
        raise RuntimeError("Invalid OCR language configuration")

    with io.BytesIO() as pixels:
        image.save(pixels, format="PNG")
        result = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", languages, "--psm", "3"],
            input=pixels.getvalue(),
            capture_output=True,
            timeout=OCR_TIMEOUT_SECONDS,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    if result.returncode != 0:
        raise RuntimeError("Tesseract could not recognize the page. Check the configured language data.")
    return result.stdout.decode("utf-8").strip()


def image_text(file_bytes, mime_type, geometry=None, profiles=None, *, source_sha256=None):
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


def _extract_enclosing_stream_dict(file_bytes, stream_start):
    """Locate and canonicalize the enclosing object dictionary immediately preceding `stream`."""
    lookback = max(0, stream_start - MAX_STREAM_HEADER_LOOKBACK)
    window = file_bytes[lookback:stream_start]
    last_endobj = window.rfind(b"endobj")
    if last_endobj != -1:
        window = window[last_endobj + 6:]
    # Decode PDF Name hex escapes (e.g. /Fl#61teDecode -> /FlateDecode) before filter inspection.
    return PDF_NAME_HEX_RE.sub(lambda m: bytes([int(m.group(1), 16)]), window)


def _decompress_bounded_flate(raw_bytes, max_stream_bytes):
    decompressor = zlib.decompressobj()
    out = decompressor.decompress(raw_bytes, max_stream_bytes + 1)
    if len(out) > max_stream_bytes or decompressor.unconsumed_tail:
        raise ValueError("PDF stream exceeds decompression safety limit")
    flushed = decompressor.flush(max_stream_bytes - len(out) + 1)
    combined = out + flushed
    if len(combined) > max_stream_bytes:
        raise ValueError("PDF stream exceeds decompression safety limit")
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
    """Fail closed before PDFium parses single- or multi-layer FlateDecode decompression bombs."""
    total_decompressed = 0
    stream_count = 0
    for match in PDF_STREAM_RE.finditer(file_bytes):
        stream_count += 1
        if stream_count > MAX_PDF_STREAMS:
            raise ValueError("PDF stream count exceeds safety limit")
        header = _extract_enclosing_stream_dict(file_bytes, match.start())
        filter_spec = header
        indirect_ref = PDF_INDIRECT_FILTER_RE.search(header)
        if indirect_ref is not None:
            filter_spec = header + b" " + _resolve_indirect_filter_target(
                file_bytes, indirect_ref.group(1), indirect_ref.group(2)
            )
        raw_stream = match.group(1)
        if raw_stream.endswith(b"\r\n"):
            raw_stream = raw_stream[:-2]
        elif raw_stream.endswith(b"\n") or raw_stream.endswith(b"\r"):
            raw_stream = raw_stream[:-1]
        if PDF_HIGH_RISK_FILTER_RE.search(filter_spec) and len(raw_stream) > MAX_HIGH_RISK_STREAM_BYTES:
            raise ValueError("PDF stream uses an oversized high-risk filter")
        flate_layers = len(PDF_FLATE_TOKEN_RE.findall(filter_spec))
        if flate_layers == 0:
            continue
        if flate_layers > MAX_FLATE_FILTER_CHAIN:
            raise ValueError("PDF stream filter chain exceeds safety limit")
        if not raw_stream:
            continue
        current = raw_stream
        try:
            for _ in range(flate_layers):
                current = _decompress_bounded_flate(current, max_stream_bytes)
                total_decompressed += len(current)
                if total_decompressed > max_total_bytes:
                    raise ValueError("PDF total decompressed size exceeds safety limit")
        except zlib.error:
            # Non-standard/predictor/encrypted stream left to PDFium validation.
            continue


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
    for image in page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]):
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


def pdf_pages(file_bytes, geometry=None, profiles=None, *, source_sha256=None):
    check_pdf_decompression_bounds(file_bytes)
    digest = source_sha256 or hashlib.sha256(file_bytes).hexdigest()
    total_chars = 0
    total_render_pixels = 0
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
                        recognized = recognize_text(image)
                    if sum(character.isalnum() for character in recognized) > embedded_count:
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


def extract_passages(file_bytes, mime_type=PDF_MIME, *, geometry=None, profiles=None):
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("Document exceeds the upload size limit")

    source_sha256 = hashlib.sha256(file_bytes).hexdigest() if profiles is not None else None
    if mime_type == PDF_MIME:
        pages = pdf_pages(file_bytes, geometry, profiles, source_sha256=source_sha256)
    elif mime_type in IMAGE_FORMATS:
        pages = [(1, image_text(file_bytes, mime_type, geometry, profiles, source_sha256=source_sha256), "ocr")]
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


def main():
    try:
        document = sys.stdin.buffer.read(MAX_FILE_BYTES + 1)
        extra_args = sys.argv[2:]
        geometry = [] if "--with-pages" in extra_args else None
        profiles = [] if "--with-profiles" in extra_args else None
        passages = extract_passages(document, sys.argv[1], geometry=geometry, profiles=profiles)
    except (ValueError, pdfium.PdfiumError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 2
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 1
    if geometry is None and profiles is None:
        result = passages
    else:
        result = {"passages": passages}
        if geometry is not None:
            result["pages"] = geometry
        if profiles is not None:
            result["profiles"] = profiles
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
