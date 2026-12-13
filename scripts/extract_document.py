import io
import json
import os
import re
import subprocess
import sys
from collections import Counter
from contextlib import closing
from itertools import islice

import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError


from document_types import IMAGE_FORMATS, MAX_FILE_BYTES, MAX_IMAGE_PIXELS, MAX_PAGES, MAX_PASSAGES, PASSAGE_CHARACTERS, PDF_MIME


MAX_PAGE_CHARACTERS = 100_000
OCR_MAX_EDGE = 3500
OCR_TIMEOUT_SECONDS = 20
MAX_LAYOUT_OBJECTS = 2000
MAX_FIGURE_CANDIDATES = 12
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


def image_text(file_bytes, mime_type, geometry=None):
    with Image.open(io.BytesIO(file_bytes), formats=[IMAGE_FORMATS[mime_type]]) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS:
            raise ValueError("Image exceeds the 20-megapixel OCR limit")
        with ImageOps.exif_transpose(source) as oriented, oriented.convert("RGBA") as image:
            if geometry is not None:
                geometry.append({"page": 1, "width": image.width, "height": image.height, "rotation": 0, "regions": []})
            image.thumbnail((OCR_MAX_EDGE, OCR_MAX_EDGE))
            with Image.new("RGBA", image.size, "white") as background:
                background.alpha_composite(image)
                with background.convert("L") as gray:
                    return recognize_text(gray)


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


def pdf_pages(file_bytes, geometry=None):
    with pdfium.PdfDocument(file_bytes) as document:
        if len(document) > MAX_PAGES:
            raise ValueError("PDF exceeds the 500-page indexing limit")
        for index in range(len(document)):
            with closing(document[index]) as page, closing(page.get_textpage()) as text_page:
                if text_page.count_chars() > MAX_PAGE_CHARACTERS:
                    raise ValueError("A PDF page exceeds the text indexing limit")
                if geometry is not None:
                    width, height = page.get_size()
                    rotation = page.get_rotation()
                    try:
                        regions = pdf_figure_regions(page, text_page, rotation)
                    except pdfium.PdfiumError:
                        # Layout is optional evidence. Keep searchable text when it is unavailable.
                        regions = []
                    geometry.append({"page": index + 1, "width": width, "height": height, "rotation": rotation,
                                     "regions": regions})
                text = text_page.get_text_bounded(errors="replace")
                embedded_count = sum(character.isalnum() for character in text)
                method = "embedded_text"
                if embedded_count == 0:
                    has_visual_content = next(page.get_objects(), None) is not None
                elif embedded_count < 80:
                    has_visual_content = has_dominant_image(page)
                else:
                    has_visual_content = False

                if has_visual_content:
                    edge = max(page.get_size())
                    if edge <= 0:
                        raise ValueError("Invalid PDF page dimensions")
                    scale = min(200 / 72, OCR_MAX_EDGE / edge)
                    with closing(page.render(scale=scale, grayscale=True)) as bitmap, bitmap.to_pil() as image:
                        recognized = recognize_text(image)
                    if sum(character.isalnum() for character in recognized) > embedded_count:
                        text, method = recognized, "ocr"
                yield index + 1, text, method


def extract_passages(file_bytes, mime_type=PDF_MIME, *, geometry=None):
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("Document exceeds the upload size limit")

    if mime_type == PDF_MIME:
        pages = pdf_pages(file_bytes, geometry)
    elif mime_type in IMAGE_FORMATS:
        pages = [(1, image_text(file_bytes, mime_type, geometry), "ocr")]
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
        geometry = [] if sys.argv[2:] == ["--with-pages"] else None
        passages = extract_passages(document, sys.argv[1], geometry=geometry)
    except (ValueError, pdfium.PdfiumError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 2
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        sys.stderr.buffer.write(str(exc).encode("utf-8", errors="replace"))
        return 1
    result = passages if geometry is None else {"passages": passages, "pages": geometry}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
