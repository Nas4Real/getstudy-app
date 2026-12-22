"""Offline renderer for the displayed-page coordinates in the evidence manifest."""

from contextlib import closing
from io import BytesIO
from math import ceil, floor
import sys

import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError

from document_types import (
    IMAGE_FORMATS, MAX_CROP_EDGE, MAX_FILE_BYTES, MAX_IMAGE_PIXELS, MAX_PAGES, PDF_MIME, crop_bounds,
)
from extract_document import check_pdf_decompression_bounds


def encode_crop(image, bounds):
    x0, y0, x1, y1 = bounds
    box = (floor(x0 * image.width), floor(y0 * image.height), ceil(x1 * image.width), ceil(y1 * image.height))
    with image.crop(box) as area:
        area.thumbnail((MAX_CROP_EDGE, MAX_CROP_EDGE), Image.Resampling.LANCZOS)
        with area.convert("RGBA") as rgba, Image.new("RGB", area.size, "white") as rgb, BytesIO() as output:
            rgb.paste(rgba, mask=rgba.getchannel("A"))
            rgb.save(output, format="PNG")
            return output.getvalue()


def render_document_crop(file_bytes, mime_type, page_number, bounds):
    bounds = crop_bounds(bounds)
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError("Document exceeds the crop input size limit")
    if type(page_number) is not int or not 1 <= page_number <= MAX_PAGES:
        raise ValueError("Crop page is out of range")
    if mime_type == PDF_MIME:
        check_pdf_decompression_bounds(file_bytes)
        with pdfium.PdfDocument(file_bytes) as document:
            if not page_number <= len(document) <= MAX_PAGES:
                raise ValueError("Crop page is out of range")
            with closing(document[page_number - 1]) as page:
                width, height = page.get_size()
                if not (0.01 <= width <= 100000 and 0.01 <= height <= 100000):
                    raise ValueError("Invalid PDF page dimensions")
                scale = min(3, MAX_CROP_EDGE / max(width, height))
                with closing(page.render(scale=scale, may_draw_forms=False, limit_image_cache=True)) as bitmap:
                    with bitmap.to_pil() as image:
                        return encode_crop(image, bounds)
    if mime_type not in IMAGE_FORMATS or page_number != 1:
        raise ValueError("Unsupported image crop")
    with Image.open(BytesIO(file_bytes), formats=[IMAGE_FORMATS[mime_type]]) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS:
            raise ValueError("Image exceeds the crop pixel limit")
        with ImageOps.exif_transpose(source) as image:
            return encode_crop(image, bounds)


def main():
    try:
        mime_type, page_number, *bounds = sys.argv[1:]
        file_bytes = sys.stdin.buffer.read(MAX_FILE_BYTES + 1)
        output = render_document_crop(file_bytes, mime_type, int(page_number), [float(value) for value in bounds])
    except (ValueError, pdfium.PdfiumError, UnidentifiedImageError, Image.DecompressionBombError):
        return 2
    sys.stdout.buffer.write(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
