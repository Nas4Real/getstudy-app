import io
import json
import os
from pathlib import Path
import shutil
import unittest
import zlib
from contextlib import closing
from unittest.mock import Mock, patch

import pypdfium2
from PIL import Image, ImageDraw, ImageFont

from extract_document import PASSAGE_CHARACTERS, extract_passages, split_passages
from index_pdf import PdfContentError, PdfLeaseLost, SupabaseIndexer, extract_in_subprocess
from parser_sandbox import DockerDocumentParser


def example_pdf():
    """A minimal two-page PDF with a blank first page."""
    content = b"BT /F1 12 Tf 30 110 Td (Example 2: The matrix inverse is unique.) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 360 144] >>",
        b"<< /Type /Page /Parent 2 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
    ]
    return make_pdf(objects)


def make_pdf(objects):
    output = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(output))
        output.extend(b"%d 0 obj\n%s\nendobj\n" % (index, obj))
    startxref = len(output)
    output.extend(b"xref\n0 %d\n0000000000 65535 f \n" % len(offsets))
    for offset in offsets[1:]:
        output.extend(b"%010d 00000 n \n" % offset)
    output.extend(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(offsets), startxref))
    return bytes(output)


def figure_pdf(content, *, rotation=0, crop_box=b""):
    pixels = zlib.compress(b"\x20\x70\xa0" * 64)
    # The long heading preserves the native-text path during these layout tests.
    content += (b" BT /F1 10 Tf 40 200 Td (Cette fiche de cours explique le fonctionnement "
                b"de plusieurs circuits logiques et leurs applications numeriques.) Tj ET")
    return make_pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 360 240] >>",
        (b"<< /Type /Page /Parent 2 0 R /Rotate %d %s /Resources << /Font << /F1 4 0 R >> "
         b"/XObject << /Im0 5 0 R >> >> /Contents 6 0 R >>" % (rotation, crop_box)),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        (b"<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceRGB "
         b"/BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n%s\nendstream" % (len(pixels), pixels)),
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
    ])


def example_image():
    image = Image.new("RGB", (1000, 260), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=42)
    draw.text((36, 72), "Example 2: The matrix inverse is unique.", font=font, fill="black")
    return image


@unittest.skipUnless(shutil.which("tesseract"), "Tesseract executable unavailable")
class OcrIndexerTests(unittest.TestCase):
    def test_png_and_jpeg_yield_source_text(self):
        for image_type, mime in (("PNG", "image/png"), ("JPEG", "image/jpeg")):
            with self.subTest(mime=mime), example_image() as image:
                stream = io.BytesIO()
                image.save(stream, format=image_type)
                self.assertEqual(extract_in_subprocess(stream.getvalue(), mime), [{
                    "page_number": 1,
                    "passage_number": 1,
                    "passage": "Example 2: The matrix inverse is unique.",
                    "extraction_method": "ocr",
                }])

    def test_scanned_pdf_cites_its_physical_page(self):
        with example_image() as image, Image.new("RGB", image.size, "white") as blank:
            stream = io.BytesIO()
            blank.save(stream, format="PDF", save_all=True, append_images=[image])
        passages = extract_in_subprocess(stream.getvalue())
        self.assertEqual(len(passages), 1)
        self.assertEqual(passages[0]["page_number"], 2)
        self.assertEqual(passages[0]["extraction_method"], "ocr")
        self.assertIn("The matrix inverse is unique.", passages[0]["passage"])

    def test_transparent_png_preserves_dark_text(self):
        with Image.new("RGBA", (1000, 260), (0, 0, 0, 0)) as image:
            font = ImageFont.load_default(size=42)
            ImageDraw.Draw(image).text((36, 72), "The matrix inverse is unique.", font=font, fill="black")
            stream = io.BytesIO()
            image.save(stream, format="PNG")
        passages = extract_in_subprocess(stream.getvalue(), "image/png")
        self.assertEqual(passages[0]["passage"], "The matrix inverse is unique.")

    def test_scan_with_short_embedded_heading_keeps_its_ocr_text(self):
        with example_image() as image, image.convert("L") as gray:
            pixels = zlib.compress(gray.tobytes())
        content = b"q 500 0 0 130 0 0 cm /Im0 Do Q BT /F1 12 Tf 20 155 Td (Algebra course worksheet) Tj ET"
        source = make_pdf([
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 500 180] >>",
            b"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 6 0 R >>",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
            b"<< /Type /XObject /Subtype /Image /Width 1000 /Height 260 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n%s\nendstream" % (len(pixels), pixels),
            b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
        ])
        passages = extract_in_subprocess(source)
        self.assertEqual(passages[0]["extraction_method"], "ocr")
        self.assertIn("The matrix inverse is unique.", passages[0]["passage"])


class PdfIndexerTests(unittest.TestCase):
    def test_manifest_keeps_blank_pages_and_display_rotation(self):
        stream = io.BytesIO()
        with pypdfium2.PdfDocument(example_pdf()) as document:
            with closing(document[1]) as rotated:
                rotated.set_rotation(90)
            document.save(stream)
        result = extract_in_subprocess(stream.getvalue(), include_pages=True)
        self.assertEqual(result["pages"], [
            {"page": 1, "width": 360.0, "height": 144.0, "rotation": 0, "regions": []},
            {"page": 2, "width": 144.0, "height": 360.0, "rotation": 90, "regions": []},
        ])
        self.assertEqual([row["page_number"] for row in result["passages"]], [2])

    def test_pdf_regions_use_explicit_french_labels_and_keep_unlabeled_images_generic(self):
        source = figure_pdf(
            b"q 120 0 0 60 195 100 cm /Im0 Do Q q 100 0 0 60 40 100 cm /Im0 Do Q "
            b"BT /F1 9 Tf 40 92 Td (Graphique 2 : courant et tension) Tj ET "
            b"BT /F1 9 Tf 195 142 Td (Tableau 3 : dans la zone) Tj ET"
        )
        result = extract_in_subprocess(source, include_pages=True)
        self.assertEqual(result["pages"][0]["page"], 1)
        regions = result["pages"][0]["regions"]
        self.assertEqual([(r["kind"], r.get("label")) for r in regions], [
            ("graph", "Graphique 2"), ("figure", None),
        ])
        self.assertAlmostEqual(regions[0]["x0"], 40 / 360, places=5)
        self.assertAlmostEqual(regions[1]["x0"], 195 / 360, places=5)
        self.assertEqual(extract_in_subprocess(source), result["passages"])

    def test_pdf_regions_publish_labels_for_raster_tables_and_equations(self):
        for caption, kind, label in (
            (b"Tableau 1 : les etats", "table", "Tableau 1"),
            (br"\311quation 2.1 : la sortie", "equation", "Équation 2.1"),
            (b"Figure 3 : les panneaux", "figure", "Figure 3"),
        ):
            with self.subTest(kind=kind):
                source = figure_pdf(b"q 160 0 0 70 40 90 cm /Im0 Do Q BT /F1 9 Tf 40 82 Td (%s) Tj ET" % caption)
                region, = extract_in_subprocess(source, include_pages=True)["pages"][0]["regions"]
                self.assertEqual((region["kind"], region["label"]), (kind, label))

    def test_layout_read_error_preserves_page_and_passages(self):
        geometry = []
        with patch("extract_document.pdf_figure_regions", side_effect=pypdfium2.PdfiumError("bad bounds")):
            self.assertEqual(extract_passages(example_pdf(), geometry=geometry), extract_passages(example_pdf()))
        self.assertEqual([page["regions"] for page in geometry], [[], []])

    def test_pdf_region_bounds_match_rendered_pixels_after_rotation_and_page_crop(self):
        for rotation in (0, 90, 180, 270):
            with self.subTest(rotation=rotation):
                source = figure_pdf(b"q 115 0 0 65 12 75 cm /Im0 Do Q", rotation=rotation,
                                    crop_box=b"/CropBox [24 18 336 222]")
                page_info = extract_in_subprocess(source, include_pages=True)["pages"][0]
                self.assertEqual(page_info["rotation"], rotation)
                region, = page_info["regions"]
                with pypdfium2.PdfDocument(source) as document, closing(document[0]) as page:
                    with closing(page.render()) as bitmap, bitmap.to_pil() as image:
                        rgb = image.convert("RGB")
                        visual_pixels = [(x, y) for y in range(image.height) for x in range(image.width)
                                         if rgb.getpixel((x, y)) == (32, 112, 160)]
                        xs, ys = zip(*visual_pixels)
                        expected = min(xs), min(ys), max(xs) + 1, max(ys) + 1
                        for field, edge, size in zip(("x0", "y0", "x1", "y1"), expected,
                                                     (image.width, image.height) * 2):
                            self.assertAlmostEqual(region[field] * size, edge, delta=1)

    def test_pdf_regions_skip_page_scans_small_decoration_and_image_tiles(self):
        content_samples = (
            b"q 360 0 0 240 0 0 cm /Im0 Do Q q 15 0 0 15 310 210 cm /Im0 Do Q",
            b"q 180 0 0 228 0 0 cm /Im0 Do Q q 180 0 0 228 180 0 cm /Im0 Do Q",
            b" ".join(b"q 42 0 0 37 %d %d cm /Im0 Do Q" % (x, y)
                      for y in (20, 80, 140) for x in (12, 72, 132, 192, 252)),
        )
        for content in content_samples:
            with self.subTest(image_count=content.count(b"/Im0")):
                result = extract_in_subprocess(figure_pdf(content), include_pages=True)
                self.assertEqual(result["pages"][0]["regions"], [])

    def test_pdf_regions_skip_images_with_content_clipping(self):
        source = figure_pdf(b"q 310 190 20 20 re W n 160 0 0 70 40 90 cm /Im0 Do Q")
        result = extract_in_subprocess(source, include_pages=True)
        self.assertEqual(result["pages"][0]["regions"], [])

    def test_pdf_regions_leave_prose_and_ambiguous_captions_unlabeled(self):
        for content in (
            b"q 160 0 0 70 40 90 cm /Im0 Do Q BT /F1 9 Tf 40 82 Td (Graph 4 is discussed on page 9.) Tj ET",
            b"q 34 0 0 70 40 90 cm /Im0 Do Q BT /F1 9 Tf 40 82 Td (Graph 4 is discussed on page 9.) Tj ET",
            b"q 160 0 0 70 48 90 cm /Im0 Do Q BT /F1 9 Tf 30 82 Td (See Graph 4: current changes.) Tj ET",
            b"q 160 0 0 70 40 90 cm /Im0 Do Q q 115 0 0 70 46 90 cm /Im0 Do Q "
            b"BT /F1 9 Tf 50 82 Td (Graph 4 : current) Tj ET",
        ):
            with self.subTest(content=content):
                result = extract_in_subprocess(figure_pdf(content), include_pages=True)
                regions = result["pages"][0]["regions"]
                self.assertTrue(regions)
                self.assertTrue(all(region["kind"] == "figure" and "label" not in region for region in regions))

    def test_sandbox_rejects_malformed_region_records(self):
        parser = DockerDocumentParser("test-parser", include_pages=True)
        valid = {"kind": "figure", "x0": 0.1, "y0": 0.1, "x1": 0.6, "y1": 0.6}
        for changes in ({"kind": "video"}, {"x0": "0.1"}, {"y1": 0.01},
                        {"label": "Figure 1\nFigure 2"}, {"label": "A" * 300}):
            with self.subTest(changes=changes):
                page = {"page": 1, "width": 360, "height": 144, "rotation": 0,
                        "regions": [{**valid, **changes}]}
                passage = {"page_number": 1, "passage_number": 1, "passage": "Une figure."}
                parser.run = Mock(return_value=json.dumps({"pages": [page], "passages": [passage]}).encode())
                with self.assertRaisesRegex(RuntimeError, "Invalid sandbox output"):
                    parser(b"fixture")

    def test_manifest_and_passages_must_refer_to_the_same_pages(self):
        parser = DockerDocumentParser("test-parser", include_pages=True)
        geometry = {"page": 1, "width": 360, "height": 144, "rotation": 0, "regions": []}
        passage = {"page_number": 2, "passage_number": 1, "passage": "Une formule."}
        for mime, pages, row in (
            ("application/pdf", [geometry], passage),
            ("application/pdf", [geometry, {**geometry, "page": 3}], passage),
            ("image/png", [geometry, {**geometry, "page": 2}], {**passage, "page_number": 1}),
        ):
            with self.subTest(mime=mime, pages=len(pages)):
                parser.run = Mock(return_value=json.dumps({"pages": pages, "passages": [row]}).encode())
                with self.assertRaisesRegex(RuntimeError, "Invalid sandbox output"):
                    parser(b"fixture", mime)

    def test_manifest_rejects_malformed_geometry(self):
        parser = DockerDocumentParser("test-parser", include_pages=True)
        geometry = {"page": 1, "width": 360, "height": 144, "rotation": 0, "regions": []}
        passage = {"page_number": 1, "passage_number": 1, "passage": "Une formule."}
        for changes in ({"width": "360"}, {"height": float("nan")}, {"rotation": False}, {"regions": {}}):
            with self.subTest(changes=changes):
                result = {"pages": [{**geometry, **changes}], "passages": [passage]}
                parser.run = Mock(return_value=json.dumps(result).encode())
                with self.assertRaisesRegex(RuntimeError, "Invalid sandbox output"):
                    parser(b"fixture")

    def test_blank_page_does_not_change_the_source_page_number(self):
        self.assertEqual(extract_passages(example_pdf()), [{
            "page_number": 2,
            "passage_number": 1,
            "passage": "Example 2: The matrix inverse is unique.",
        }])

    def test_long_passages_preserve_source_text_and_stay_bounded(self):
        source = " ".join(["énergie والحركة example"] * 200)
        passages = list(split_passages(source))
        self.assertGreater(len(passages), 1)
        self.assertTrue(all(0 < len(text) <= PASSAGE_CHARACTERS for text in passages))
        self.assertEqual(" ".join(passages), source)

    def test_subprocess_returns_the_same_pages(self):
        source = example_pdf()
        self.assertEqual(extract_in_subprocess(source), extract_passages(source))

    def test_invalid_pdf_is_a_content_error(self):
        with self.assertRaises(PdfContentError):
            extract_in_subprocess(b"Not a PDF")

    def test_remote_worker_requires_isolated_extraction(self):
        with patch.dict(os.environ):
            os.environ.pop("GETSTUDY_PARSER_IMAGE", None)
            with self.assertRaisesRegex(ValueError, "GETSTUDY_PARSER_IMAGE"):
                SupabaseIndexer("https://getstudy.example", "placeholder")

    def test_worker_can_use_an_isolated_extractor(self):
        extractor = Mock(return_value=extract_passages(example_pdf()))
        indexer = SupabaseIndexer("https://getstudy.example", "placeholder", extractor=extractor)
        indexer.request = Mock(side_effect=[
            b'[{"storage_path":"file.pdf","storage_object_id":"source","storage_version":"current","mime_type":"application/pdf"}]',
            example_pdf(),
            b"1",
        ])
        self.assertEqual(indexer.index_document("fixture"), 1)
        extractor.assert_called_once_with(example_pdf(), "application/pdf")

    def test_worker_discards_extraction_when_lease_is_lost(self):
        extractor = Mock(return_value=extract_passages(example_pdf()))
        indexer = SupabaseIndexer("https://getstudy.example", "placeholder", extractor=extractor)
        indexer.request = Mock(side_effect=[
            b'[{"storage_path":"file.pdf","storage_object_id":"source","storage_version":"current","mime_type":"application/pdf"}]',
            example_pdf(),
            b"true",
            b"false",
        ])
        with self.assertRaises(PdfLeaseLost):
            indexer.index_document("fixture", {
                "job_id": 1, "attempt": 2, "storage_object_id": "source", "storage_version": "current",
            })
        self.assertEqual(indexer.request.call_count, 4)
        self.assertTrue(all("publish" not in call.args[0] for call in indexer.request.call_args_list))

    def test_sandbox_rejects_invalid_passage_records(self):
        good = {"page_number": 2, "passage_number": 1, "passage": "Texte de la page."}
        invalid = {
            "object instead of list": good,
            "empty": [],
            "non-object row": [True],
            "invalid page": [{**good, "page_number": 501}],
            "boolean page": [{**good, "page_number": True}],
            "invalid ordinal": [{**good, "passage_number": 0}],
            "missing passage": [{"page_number": 2, "passage_number": 1}],
            "invalid extraction method": [{**good, "extraction_method": []}],
            "duplicate reference": [good, good],
            "empty text": [{**good, "passage": "  "}],
            "oversized text": [{**good, "passage": "a" * (PASSAGE_CHARACTERS + 1)}],
            "null in text": [{**good, "passage": "a\x00b"}],
            "unknown field": [{**good, "storage_path": "other.pdf"}],
            "excessive nesting": None,
        }
        parser = DockerDocumentParser("test-parser")
        for name, records in invalid.items():
            with self.subTest(name=name):
                encoded = (b"[" * 2000 + b"]" * 2000) if records is None else json.dumps(records).encode()
                parser.run = Mock(return_value=encoded)
                with self.assertRaisesRegex(RuntimeError, "Invalid sandbox output"):
                    parser(example_pdf())

    def test_sandbox_preserves_valid_source_page_and_extraction_method(self):
        parser = DockerDocumentParser("test-parser")
        rows = [{"page_number": 2, "passage_number": 1, "passage": "Énergie", "extraction_method": "ocr"}]
        parser.run = Mock(return_value=json.dumps(rows).encode())
        self.assertEqual(parser(example_pdf()), rows)

    def test_sandbox_uses_an_empty_docker_client_config(self):
        parser = DockerDocumentParser("test-parser")
        config_paths = []

        def run(command, name, source, env=None):
            self.assertIsNotNone(env)
            config = Path(env["DOCKER_CONFIG"])
            self.assertTrue(config.is_dir())
            self.assertEqual(list(config.iterdir()), [])
            config_paths.append(config)
            return json.dumps(extract_passages(example_pdf())).encode()

        parser.run = run
        parser(example_pdf())
        self.assertFalse(config_paths[0].exists())


class DocumentCropTests(unittest.TestCase):
    def test_pdf_crop_contains_the_figure_on_a_rotated_cropped_page(self):
        from render_document_crop import render_document_crop

        for rotation in (0, 90, 180, 270):
            with self.subTest(rotation=rotation):
                source = figure_pdf(b"q 115 0 0 65 12 75 cm /Im0 Do Q", rotation=rotation,
                                    crop_box=b"/CropBox [24 18 336 222]")
                region, = extract_in_subprocess(source, include_pages=True)["pages"][0]["regions"]
                bounds = [region[key] for key in ("x0", "y0", "x1", "y1")]
                png = render_document_crop(source, "application/pdf", 1, bounds)
                with Image.open(io.BytesIO(png)) as crop:
                    colors = crop.getcolors(crop.width * crop.height)
                    figure_pixels = sum(count for count, color in colors if color == (32, 112, 160))
                    self.assertGreater(figure_pixels, crop.width * crop.height * 0.95)

    def test_image_crop_follows_exif_orientation_and_has_bounded_png_output(self):
        from render_document_crop import render_document_crop

        source = io.BytesIO()
        with Image.new("RGB", (1900, 200), "blue") as image:
            ImageDraw.Draw(image).rectangle((0, 0, 949, 199), fill="red")
            exif = image.getexif()
            exif[274] = 6
            image.save(source, format="JPEG", exif=exif)
        png = render_document_crop(source.getvalue(), "image/jpeg", 1, (0, 0, 1, 0.49))
        with Image.open(io.BytesIO(png)) as crop:
            self.assertEqual(crop.size, (200, 931))
            self.assertGreater(crop.getpixel((100, 850))[0], 245)
        full = render_document_crop(source.getvalue(), "image/jpeg", 1, (0, 0, 1, 1))
        with Image.open(io.BytesIO(full)) as crop:
            self.assertLessEqual(max(crop.size), 1600)

    def test_renderer_rejects_invalid_bounds_and_page(self):
        from render_document_crop import render_document_crop

        for page, bounds in ((3, (0, 0, 1, 1)), (1, (0, 0, float("nan"), 1)),
                             (1, (0.8, 0, 0.2, 1)), (1, (0, 0, 1.1, 1))):
            with self.subTest(page=page, bounds=bounds), self.assertRaises(ValueError):
                render_document_crop(example_pdf(), "application/pdf", page, bounds)

    def test_crop_sandbox_rejects_an_invalid_or_oversized_png(self):
        from document_crop import DockerDocumentCrop
        from render_document_crop import render_document_crop

        renderer = DockerDocumentCrop("test-parser")
        png = render_document_crop(example_pdf(), "application/pdf", 2, (0, 0, 1, 1))
        renderer.execute = Mock(return_value=png)
        self.assertEqual(renderer(example_pdf(), "application/pdf", 2, (0, 0, 1, 1)), png)
        oversized = png[:16] + (1601).to_bytes(4, "big") + png[20:]
        corrupted = png[:42] + bytes([png[42] ^ 1]) + png[43:]
        for output in (b"not an image", oversized, png[:33], png[:-12], corrupted):
            with self.subTest(output=output[:24]), self.assertRaises(RuntimeError):
                renderer.execute.return_value = output
                renderer(example_pdf(), "application/pdf", 2, (0, 0, 1, 1))

    def test_crop_source_read_stops_when_the_read_budget_expires(self):
        from unittest.mock import MagicMock
        from document_crop import SupabaseCropSupervisor

        supervisor = SupabaseCropSupervisor("http://127.0.0.1:55421", "test-public", Mock())
        supervisor.opener = MagicMock()
        response = supervisor.opener.open.return_value.__enter__.return_value
        response.read1.side_effect = [b"partial", b"must not be read"]
        with patch("document_crop.monotonic", side_effect=[0, 1, 22]):
            with self.assertRaisesRegex(RuntimeError, "deadline"):
                supervisor.read("test-session", "/crop-source", limit=64)
        response.read1.assert_called_once()

    def test_supervisor_fences_access_digest_and_post_render_revocation(self):
        from hashlib import sha256

        from document_crop import CropUnavailable, SupabaseCropSupervisor

        source = example_pdf()
        descriptor = {"storage_path": "owner/document", "storage_object_id": "test-object",
                      "storage_version": "v1", "source_sha256": sha256(source).hexdigest(),
                      "mime_type": "application/pdf", "bounds": [0.1, 0.2, 0.8, 0.9]}
        for lookups, file_bytes, calls in (([None], source, 0), ([descriptor], b"changed", 0),
                                           ([descriptor, None], source, 1),
                                           ([descriptor, {**descriptor, "storage_version": "v2"}], source, 1),
                                           ([descriptor, descriptor], source, 1)):
            with self.subTest(lookups=lookups, calls=calls):
                renderer = Mock(return_value=b"png")
                supervisor = SupabaseCropSupervisor("http://127.0.0.1:55421", "test-public", renderer)
                supervisor.read = Mock(side_effect=[
                    json.dumps(lookups[0]).encode(), file_bytes, *[json.dumps(item).encode() for item in lookups[1:]],
                ])
                if lookups == [descriptor, descriptor]:
                    self.assertEqual(supervisor.crop("test-session", "92000000-0000-4000-8000-000000000081", 2, 1), b"png")
                else:
                    with self.assertRaises(CropUnavailable):
                        supervisor.crop("test-session", "92000000-0000-4000-8000-000000000081", 2, 1)
                self.assertEqual(renderer.call_count, calls)
                if calls:
                    renderer.assert_called_once_with(source, "application/pdf", 2, (0.1, 0.2, 0.8, 0.9))
                if lookups == [None]:
                    supervisor.read.assert_called_once()
