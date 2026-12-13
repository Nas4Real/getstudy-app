"""Authorize and render private document evidence within a trusted server process."""

from hashlib import sha256
import json
from struct import unpack_from
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, build_opener
from uuid import UUID
from zlib import crc32

from document_http import RejectRedirects, supabase_origin
from document_types import IMAGE_FORMATS, MAX_CROP_EDGE, MAX_FILE_BYTES, MAX_PAGE_REGIONS, MAX_PAGES, PDF_MIME, crop_bounds
from parser_sandbox import DockerDocumentSandbox

SOURCE_READ_SECONDS = 20


class CropUnavailable(ValueError):
    """The requested evidence is absent, no longer current, or inaccessible."""


def validate_crop_png(output):
    """Check the renderer's bounded RGB PNG framing without decoding pixels."""
    if len(output) < 33 or not output.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"):
        raise RuntimeError("Invalid PNG from the document sandbox")
    width, height = unpack_from(">II", output, 16)
    if not (1 <= width <= MAX_CROP_EDGE and 1 <= height <= MAX_CROP_EDGE):
        raise RuntimeError("Crop exceeds the output pixel limit")
    if output[24:29] != b"\x08\x02\x00\x00\x00":
        raise RuntimeError("Unexpected PNG encoding from the document sandbox")

    position = 8
    has_pixels = False
    chunks = memoryview(output)
    while position + 12 <= len(output):
        size, kind = unpack_from(">I4s", output, position)
        end = position + size + 8
        if end + 4 > len(output) or crc32(chunks[position + 4:end]) != unpack_from(">I", output, end)[0]:
            break
        if position != 8:
            if kind == b"IEND" and size == 0 and has_pixels and end + 4 == len(output):
                return
            if kind != b"IDAT" or size == 0:
                break
            has_pixels = True
        position = end + 4
    raise RuntimeError("Incomplete or corrupt PNG from the document sandbox")


class DockerDocumentCrop(DockerDocumentSandbox):
    def __init__(self, image):
        super().__init__(image, timeout=15)

    def __call__(self, source, mime_type, page, bounds):
        if mime_type != PDF_MIME and mime_type not in IMAGE_FORMATS:
            raise ValueError("Unsupported crop source type")
        arguments = (mime_type, str(page), *(str(value) for value in crop_bounds(bounds)))
        output = self.execute(source, "/app/render_document_crop.py", arguments)
        validate_crop_png(output)
        return output


class SupabaseCropSupervisor:
    def __init__(self, origin, publishable_key, renderer):
        self.origin, _ = supabase_origin(origin)
        if not publishable_key:
            raise ValueError("A Supabase publishable key is required")
        self.publishable_key = publishable_key
        self.renderer = renderer
        self.opener = build_opener(RejectRedirects())

    def read(self, token, path, *, body=None, limit):
        request = Request(self.origin + path, data=body, headers={
            "apikey": self.publishable_key,
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Cache-Control": "no-cache",
        })
        deadline = monotonic() + SOURCE_READ_SECONDS
        try:
            with self.opener.open(request, timeout=10) as response:
                data = bytearray()
                while monotonic() < deadline:
                    chunk = response.read1(min(65536, limit + 1 - len(data)))
                    if monotonic() >= deadline:
                        break
                    if not chunk:
                        return bytes(data)
                    data.extend(chunk)
                    if len(data) > limit:
                        raise RuntimeError("Crop source response exceeded its byte limit")
        except HTTPError as error:
            error.close()
            if error.code in (401, 403, 404):
                raise CropUnavailable("Document crop source is unavailable") from None
            raise RuntimeError(f"Crop source request returned HTTP {error.code}") from None
        except (URLError, TimeoutError):
            raise RuntimeError("Crop source request failed") from None
        raise RuntimeError("Crop source response exceeded its deadline")

    def crop(self, token, document_id, page, region=None, *, expected=None):
        if not token or any(char.isspace() for char in token):
            raise CropUnavailable("A student session is required")
        if type(page) is not int or not 1 <= page <= MAX_PAGES:
            raise ValueError("Crop page is out of range")
        if region is not None and (type(region) is not int or not 1 <= region <= MAX_PAGE_REGIONS):
            raise ValueError("Crop region is out of range")

        args = json.dumps({"p_document_id": str(UUID(document_id)), "p_page": page, "p_region": region}).encode()
        lookup_path = "/rest/v1/rpc/get_document_crop_source"
        descriptor = json.loads(self.read(token, lookup_path, body=args, limit=4096))
        if descriptor is None:
            raise CropUnavailable("Document crop source is unavailable")
        if expected is not None and any(
            descriptor[key] != expected[key] for key in ("storage_object_id", "storage_version", "source_sha256", "bounds")
        ):
            raise CropUnavailable("Crop grant does not match the current source")
        bounds = crop_bounds(descriptor["bounds"])
        path = quote(descriptor["storage_path"], safe="/")
        source = self.read(token, "/storage/v1/object/authenticated/study-documents/" + path, limit=MAX_FILE_BYTES)
        if sha256(source).hexdigest() != descriptor["source_sha256"]:
            raise CropUnavailable("Document crop source changed")

        output = self.renderer(source, descriptor["mime_type"], page, bounds)
        current = json.loads(self.read(token, lookup_path, body=args, limit=4096))
        if current != descriptor:
            raise CropUnavailable("Document crop authorization changed")
        return output
