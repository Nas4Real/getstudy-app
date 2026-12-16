PDF_MIME = "application/pdf"
IMAGE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG"}
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_IMAGE_PIXELS = 20_000_000
MAX_TOTAL_PAGE_PIXELS = 400_000_000
MAX_PDF_DECOMPRESSED_BYTES = 128 * 1024 * 1024
MAX_PDF_STREAM_DECOMPRESSED_BYTES = 32 * 1024 * 1024
MAX_PAGES = 500
MAX_PASSAGES = 1000
PASSAGE_CHARACTERS = 1200
MAX_PAGE_REGIONS = 128
PAGE_REGION_KINDS = ("text", "heading", "theorem", "exercise", "equation", "graph", "figure", "table")
MAX_CROP_EDGE = 1600
PARSER_REVISION = "getstudy-pdfium-v2"
COORDINATE_SYSTEM = "top_left_rotated_normalized"
QUALITY_STATES = ("reliable", "uncertain", "scan_ocr", "empty")


def crop_bounds(bounds):
    if not isinstance(bounds, (list, tuple)) or len(bounds) != 4:
        raise ValueError("Expected four crop coordinates")
    if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in bounds):
        raise ValueError("Crop coordinates must be normalized")
    x0, y0, x1, y1 = bounds
    if x0 >= x1 or y0 >= y1:
        raise ValueError("Crop must have positive width and height")
    return x0, y0, x1, y1
