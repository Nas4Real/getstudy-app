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


class WorkerReliabilityTests(unittest.TestCase):
    def test_compute_backoff_doubles_and_caps(self):
        from index_pdf import compute_backoff_seconds

        self.assertEqual(compute_backoff_seconds(0, base=5.0, cap=60.0), 5.0)
        self.assertEqual(compute_backoff_seconds(1, base=5.0, cap=60.0), 5.0)
        self.assertEqual(compute_backoff_seconds(2, base=5.0, cap=60.0), 10.0)
        self.assertEqual(compute_backoff_seconds(3, base=5.0, cap=60.0), 20.0)
        self.assertEqual(compute_backoff_seconds(4, base=5.0, cap=60.0), 40.0)
        self.assertEqual(compute_backoff_seconds(5, base=5.0, cap=60.0), 60.0)
        self.assertEqual(compute_backoff_seconds(10, base=5.0, cap=60.0), 60.0)

    def test_compute_queue_wait_ms_parses_iso_and_clamps_negative(self):
        from datetime import datetime, timezone
        from index_pdf import compute_queue_wait_ms

        now = datetime(2026, 12, 14, 18, 0, 5, tzinfo=timezone.utc)
        self.assertEqual(compute_queue_wait_ms("2026-12-14T18:00:02.500Z", now_utc=now), 2500)
        self.assertEqual(compute_queue_wait_ms("2026-12-14T18:00:09+00:00", now_utc=now), 0)
        self.assertIsNone(compute_queue_wait_ms(None, now_utc=now))
        self.assertIsNone(compute_queue_wait_ms("not-a-timestamp", now_utc=now))

    def test_process_next_job_records_metrics_and_survives_metric_error(self):
        from index_pdf import process_next_job

        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.claim_next_job = Mock(return_value={
            "job_id": 42,
            "attempt": 1,
            "document_id": "18200000-0000-4000-8000-000000000001",
            "storage_object_id": "18300000-0000-4000-8000-000000000001",
            "storage_version": "v1",
            "enqueued_at": "2026-12-14T18:00:00+00:00",
        })
        indexer.index_document = Mock(return_value=7)
        indexer.record_heartbeat = Mock()
        indexer.record_metric = Mock()

        result = process_next_job(indexer, worker_id="w-1")
        self.assertEqual(result["outcome"], "published")
        self.assertEqual(result["passage_count"], 7)
        indexer.record_metric.assert_called_once()
        kwargs = indexer.record_metric.call_args.kwargs
        self.assertEqual(kwargs["passage_count"], 7)
        self.assertEqual(kwargs["worker_id"], "w-1")

    def test_run_worker_backs_off_on_errors_and_stops_gracefully(self):
        import threading
        from index_pdf import run_worker

        stop_event = threading.Event()
        sleeps = []
        calls = {"n": 0}

        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.record_heartbeat = Mock()

        def fake_claim():
            calls["n"] += 1
            if calls["n"] in (1, 2):
                raise OSError("temporary network outage")
            return None

        indexer.claim_next_job = fake_claim

        def fake_sleep(seconds):
            sleeps.append(seconds)
            if len(sleeps) >= 3:
                stop_event.set()

        run_worker(
            indexer,
            once=False,
            worker_id="w-backoff",
            poll_seconds=5.0,
            max_backoff_seconds=60.0,
            stop_event=stop_event,
            sleep_fn=fake_sleep,
        )
        # Error 1 -> 5.0s, Error 2 -> 10.0s, Recovery (empty poll) -> reset to 5.0s
        self.assertEqual(sleeps, [5.0, 10.0, 5.0])
        statuses = [call.args[1] for call in indexer.record_heartbeat.call_args_list]
        self.assertEqual(statuses[0], "idle")
        self.assertIn("error", statuses)
        self.assertEqual(statuses[-1], "stopping")

    def test_run_worker_respects_max_jobs_and_tracks_failure_counts(self):
        from index_pdf import run_worker

        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.record_heartbeat = Mock()
        indexer.record_metric = Mock()
        indexer.claim_next_job = Mock(side_effect=[
            {
                "job_id": 101, "attempt": 1, "document_id": "18200000-0000-4000-8000-000000000001",
                "storage_object_id": "obj1", "storage_version": "v1", "enqueued_at": None,
            },
            {
                "job_id": 102, "attempt": 1, "document_id": "18200000-0000-4000-8000-000000000002",
                "storage_object_id": "obj2", "storage_version": "v1", "enqueued_at": None,
            },
        ])
        indexer.index_document = Mock(side_effect=[3, PdfContentError("corrupt pdf")])
        indexer.request = Mock(return_value=b"true")

        run_worker(indexer, once=False, worker_id="w-batch", max_jobs=2, sleep_fn=lambda _s: None)
        self.assertEqual(indexer.claim_next_job.call_count, 2)
        processed_deltas = sum(c.kwargs.get("processed_delta", 0) for c in indexer.record_heartbeat.call_args_list)
        failed_deltas = sum(c.kwargs.get("failed_delta", 0) for c in indexer.record_heartbeat.call_args_list)
        self.assertEqual(processed_deltas, 1)
        self.assertEqual(failed_deltas, 1)

    def test_heartbeat_and_metric_rpc_failures_do_not_crash_worker(self):
        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.request = Mock(side_effect=OSError("telemetry endpoint unreachable"))
        # Neither telemetry call may propagate network failures
        indexer.record_heartbeat("w-err", "idle")
        indexer.record_metric(1, "18200000-0000-4000-8000-000000000001", 1, "published", process_ms=50)
        self.assertEqual(indexer.request.call_count, 2)

    def test_http_client_exceptions_normalize_to_oserror_and_are_isolated(self):
        import http.client
        from unittest.mock import MagicMock

        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.opener = MagicMock()
        indexer.opener.open.side_effect = http.client.IncompleteRead(b"partial")
        with self.assertRaises(OSError):
            indexer.request("/rest/v1/rpc/claim_pdf_index_job_v2", payload={})

        indexer.opener.open.side_effect = http.client.BadStatusLine("HTTP/1.1")
        # Telemetry must swallow normalized HTTPException cleanly without propagating
        indexer.record_heartbeat("w-http", "idle")
        indexer.record_metric(1, "18200000-0000-4000-8000-000000000001", 1, "retry", process_ms=10)

    def test_busy_heartbeat_refreshes_during_long_jobs_and_long_poll_sleeps(self):
        import threading
        import time
        from index_pdf import process_next_job, run_worker

        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.record_heartbeat = Mock()
        indexer.record_metric = Mock()
        indexer.claim_next_job = Mock(return_value={
            "job_id": 77,
            "attempt": 1,
            "document_id": "18200000-0000-4000-8000-000000000001",
            "storage_object_id": "obj",
            "storage_version": "v1",
            "enqueued_at": None,
        })

        def slow_index(_doc_id, job=None):
            time.sleep(0.18)
            return 2

        indexer.index_document = slow_index
        result = process_next_job(indexer, worker_id="w-long", heartbeat_interval=0.05)
        self.assertEqual(result["outcome"], "published")
        busy_calls = [c for c in indexer.record_heartbeat.call_args_list if c.args[1] == "busy"]
        self.assertGreaterEqual(len(busy_calls), 2, "busy heartbeat must refresh during long-running jobs")

        # Chunked sleep keeps heartbeats fresh even when poll_seconds > heartbeat_interval
        indexer.record_heartbeat.reset_mock()
        indexer.claim_next_job = Mock(return_value=None)
        stop = threading.Event()
        chunks = []

        def fake_wait(step):
            chunks.append(step)
            if len(chunks) >= 3:
                stop.set()

        run_worker(
            indexer,
            once=False,
            worker_id="w-poll",
            poll_seconds=90.0,
            heartbeat_interval=30.0,
            stop_event=stop,
            sleep_fn=fake_wait,
        )
        self.assertEqual(chunks, [30.0, 30.0, 30.0])
        idle_calls = [c for c in indexer.record_heartbeat.call_args_list if c.args[1] == "idle"]
        self.assertGreaterEqual(len(idle_calls), 3)

    def test_idle_worker_with_short_poll_still_emits_periodic_heartbeats(self):
        import threading
        from index_pdf import run_worker

        clock = {"now": 100.0}
        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer.record_heartbeat = Mock()
        indexer.claim_next_job = Mock(return_value=None)
        stop = threading.Event()
        sleeps = []

        def fake_wait(step):
            sleeps.append(step)
            clock["now"] += step
            if len(sleeps) >= 7:
                stop.set()

        with patch("index_pdf.time.monotonic", side_effect=lambda: clock["now"]):
            run_worker(
                indexer,
                once=False,
                worker_id="w-idle-short",
                poll_seconds=5.0,
                heartbeat_interval=15.0,
                stop_event=stop,
                sleep_fn=fake_wait,
            )

        # Startup + t=115 + t=130 => at least 3 idle heartbeats across 7 x 5s empty polls
        idle_calls = [c for c in indexer.record_heartbeat.call_args_list if c.args[1] == "idle"]
        self.assertGreaterEqual(len(idle_calls), 3)

    def test_validate_worker_id_and_cli_reject_invalid_values(self):
        from index_pdf import main, validate_worker_id

        self.assertEqual(validate_worker_id("worker-01"), "worker-01")
        for bad in ("", "a" * 129, "bad\nid", "bad\x00id"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_worker_id(bad)

        for argv in (
            ["index_pdf.py", "--worker", "--poll-seconds", "nan"],
            ["index_pdf.py", "--worker", "--poll-seconds", "inf"],
            ["index_pdf.py", "--worker", "--worker-id", ""],
        ):
            with self.subTest(argv=argv), patch("sys.argv", argv), self.assertRaises(SystemExit) as cm:
                main()
            self.assertEqual(cm.exception.code, 2)


class Phase0APageQualityAndBoundsTests(unittest.TestCase):
    def test_footer_bearing_scanned_page_triggers_ocr_and_scan_profile(self):
        # 18-char footer (WWW.TUNIVERSITY.TN) + 70% page-area raster image must trigger OCR fallback.
        pixels = zlib.compress(b"\xef" * (64 * 64))
        content = b"q 420 0 0 150 40 20 cm /Im0 Do Q BT /F1 10 Tf 160 6 Td (WWW.TUNIVERSITY.TN) Tj ET"
        scanned_pdf = make_pdf([
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 500 180] >>",
            b"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 6 0 R >>",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
            b"<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n%s\nendstream" % (len(pixels), pixels),
            b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
        ])
        profiles = []
        with patch("extract_document.recognize_text", return_value="Exercice 1 : Calculer la limite de la suite un.") as ocr_mock:
            passages = extract_passages(scanned_pdf, profiles=profiles)
        ocr_mock.assert_called_once()
        self.assertEqual(passages[0]["extraction_method"], "ocr")
        self.assertEqual(profiles[0]["quality_state"], "scan_ocr")
        self.assertEqual(profiles[0]["coordinate_system"], "top_left_rotated_normalized")
        self.assertEqual(profiles[0]["parser_revision"], "getstudy-pdfium-v2")
        self.assertRegex(profiles[0]["page_digest"], r"^[0-9a-f]{64}$")

    def test_digital_math_glyph_corruption_flags_uncertain_and_clean_french_math_flags_reliable(self):
        from extract_document import classify_text_math_quality

        corrupt_samples = [
            ("pua", "Theoreme 2 : f(x) = \ue012 x + 1 pour tout x reel."),
            ("replacement", "On calcule l'integrale \ufffd x dx = x^2 / 2."),
            ("cid", "La formule (cid:17) donne y'(t) = -y(t)."),
            ("dropped_op", "On obtient a   b = 2 et c = 4   5 dans R."),
            ("broken_fraction", "Valeur exacte :\n1\n---\n2\nfin."),
            ("mojibake", "Equation : x âˆ‘ y = 0 et Ã©nergie."),
        ]
        for label, sample in corrupt_samples:
            with self.subTest(label=label):
                res = classify_text_math_quality(sample)
                self.assertEqual(res["quality_state"], "uncertain")
                self.assertTrue(len(res["signals"]) >= 1)

        clean = "Théorème 2 : Soit f(x) = x^2 + 2x + 1 pour tout x réel. Alors f'(x) = 2x + 2."
        clean_res = classify_text_math_quality(clean)
        self.assertEqual(clean_res["quality_state"], "reliable")
        self.assertEqual(clean_res["signals"], [])

        # F3 regression: PDFium \r\n\r\n paragraph breaks after `= 0` / `= x` MUST stay reliable (no false positive!)
        clean_crlf_para = "On obtient finalement y(0) = 0\r\n\r\nExercice 3 : Calculer la derivée f'(x) = x\r\n\r\nSolution : simple."
        crlf_res = classify_text_math_quality(clean_crlf_para)
        self.assertEqual(crlf_res["quality_state"], "reliable")
        self.assertEqual(crlf_res["signals"], [])

        # F3 regression: embedded NUL byte triggers control corruption AND page_digest normalizes \r\n/\x00
        nul_res = classify_text_math_quality("Equation y = x\x00 + 1")
        self.assertEqual(nul_res["quality_state"], "uncertain")
        self.assertIn("cid_or_control_corruption", nul_res["signals"])

        from extract_document import build_page_representation_metadata
        meta_crlf = build_page_representation_metadata(
            1, source_sha256="a" * 64, text="Ligne 1\r\nLigne 2", method="embedded_text",
            width=360.0, height=144.0, rotation=0, regions=[],
        )
        meta_lf = build_page_representation_metadata(
            1, source_sha256="a" * 64, text="Ligne 1\nLigne 2", method="embedded_text",
            width=360.0, height=144.0, rotation=0, regions=[],
        )
        self.assertEqual(meta_crlf["page_digest"], meta_lf["page_digest"])

        # End-to-end profile emission on clean PDF preserves backward-compatible geometry
        geometry = []
        profiles = []
        passages = extract_passages(example_pdf(), geometry=geometry, profiles=profiles)
        self.assertEqual(len(passages), 1)
        self.assertEqual(len(geometry), 2)
        self.assertEqual(len(profiles), 2)
        self.assertEqual(profiles[0]["quality_state"], "empty")
        self.assertEqual(profiles[1]["quality_state"], "reliable")
        self.assertEqual(profiles[1]["coordinate_system"], "top_left_rotated_normalized")
        self.assertIn(":p2:getstudy-pdfium-v2:embedded_text", profiles[1]["representation_id"])
        self.assertEqual(set(geometry[1].keys()), {"page", "width", "height", "rotation", "regions"})

    def test_decompression_bomb_pixel_limit_and_page_count_bounds_fail_closed(self):
        from document_types import MAX_PAGES
        from extract_document import check_pdf_decompression_bounds

        # 1. FlateDecode decompression bomb rejected before PDFium touches it (including no-EOL endstream, >512B dict, and chained /FlateDecode)
        bomb_payload = zlib.compress(b"A" * (2 * 1024 * 1024), level=9)
        fake_bomb_pdf = b"%%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length %d >>\nstream\n%s\nendstream\nendobj\n" % (
            len(bomb_payload), bomb_payload,
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(fake_bomb_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        no_eol_bomb = b"%%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length %d >>\nstream\n%sendstream\nendobj\n" % (
            len(bomb_payload), bomb_payload,
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(no_eol_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        long_dict_pad = b" " * 1024
        long_dict_bomb = b"%%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode %s /Length %d >>\nstream\n%s\nendstream\nendobj\n" % (
            long_dict_pad, len(bomb_payload), bomb_payload,
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(long_dict_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        chained_payload = zlib.compress(bomb_payload, level=9)
        chained_bomb = b"%%PDF-1.4\n1 0 obj\n<< /Filter [/FlateDecode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n" % (
            len(chained_payload), chained_payload,
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(chained_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        hex_escaped_bomb = b"%%PDF-1.4\n1 0 obj\n<< /Filter /Fl#61teDecode /Length %d >>\nstream\n%s\nendstream\nendobj\n" % (
            len(bomb_payload), bomb_payload,
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(hex_escaped_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        indirect_filter_bomb = (
            b"%%PDF-1.4\n9 0 obj\n/Fl#61teDecode\nendobj\n"
            b"1 0 obj\n<< /Filter 9 0 R /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(bomb_payload), bomb_payload)
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(indirect_filter_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # 1a. Legitimate ASCII85Decode / ASCIIHexDecode + FlateDecode course PDF streams pass,
        # while bombs, z-expansion bombs, corrupt payloads, and unsupported chained filters still fail closed.
        import base64
        small_flate = zlib.compress(b"Chapitre 5: Les pointeurs en C.\n" * 4, level=6)
        valid_a85_stream = base64.a85encode(small_flate, adobe=False) + b"~>"
        valid_a85_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(valid_a85_stream), valid_a85_stream)
        )
        check_pdf_decompression_bounds(valid_a85_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        valid_ahx_stream = small_flate.hex().encode("ascii") + b">"
        valid_ahx_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCIIHexDecode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(valid_ahx_stream), valid_ahx_stream)
        )
        check_pdf_decompression_bounds(valid_ahx_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        a85_bomb_stream = base64.a85encode(bomb_payload, adobe=False) + b"~>"
        a85_bomb_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(a85_bomb_stream), a85_bomb_stream)
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(a85_bomb_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        ahx_bomb_stream = bomb_payload.hex().encode("ascii") + b">"
        ahx_bomb_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/A85 /Fl] /Length 1 >>\nstream\n%s\nendstream\nendobj\n"
            % (b"z" * 20_000)
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit|ASCII85"):
            check_pdf_decompression_bounds(ahx_bomb_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        ahx_flate_bomb_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCIIHexDecode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(ahx_bomb_stream), ahx_bomb_stream)
        )
        with self.assertRaisesRegex(ValueError, "decompression safety limit"):
            check_pdf_decompression_bounds(ahx_flate_bomb_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        unsupported_chain_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/DCTDecode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(small_flate), small_flate)
        )
        with self.assertRaisesRegex(ValueError, "unsupported chained filter"):
            check_pdf_decompression_bounds(unsupported_chain_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # Decoy indirect /Filter reference MUST NOT bypass FlateDecode bomb inspection (P1)
        decoy_indirect_bomb = (
            b"%%PDF-1.4\n9 0 obj\n[]\nendobj\n"
            b"1 0 obj\n<< /Meta << /Filter 9 0 R >> /Filter /FlateDecode /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(bomb_payload), bomb_payload)
        )
        with self.assertRaises(ValueError):
            check_pdf_decompression_bounds(decoy_indirect_bomb, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # Post-Flate ASCII85Decode (4x z-expansion multiplier) MUST be rejected fail-closed (P2)
        post_flate_a85_chunk = zlib.compress(b"z" * 16_000, level=9)
        post_flate_a85_pdf = b"%%PDF-1.4\n" + b"".join(
            b"%d 0 obj\n<< /Filter [/FlateDecode /ASCII85Decode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (i + 1, len(post_flate_a85_chunk), post_flate_a85_chunk)
            for i in range(8)
        )
        with self.assertRaisesRegex(ValueError, "unsupported chained filter"):
            check_pdf_decompression_bounds(post_flate_a85_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # Valid 55 KiB stored-block Flate stream encoded in ASCII85 (~70 KiB encoded) MUST pass under 64 KiB decoded cap (P3)
        raw_55k = bytes([i % 251 for i in range(55 * 1024)])
        flate_55k = zlib.compress(raw_55k, level=0)
        a85_55k = base64.a85encode(flate_55k, adobe=False) + b"~>"
        self.assertGreater(len(a85_55k), 64 * 1024)
        self.assertLess(len(flate_55k), 64 * 1024)
        valid_55k_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length %d >>\nstream\n%s\nendstream\nendobj\n"
            % (len(a85_55k), a85_55k)
        )
        check_pdf_decompression_bounds(valid_55k_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # Valid no-EOL FlateDecode stream whose Adler-32 checksum ends in 0x0a MUST NOT be falsely rejected (P2)
        adler_lf_payload = None
        for n in range(1000):
            cand = zlib.compress(f"Valid course line {n} text".encode("ascii"), level=6)
            if cand.endswith(b"\n"):
                adler_lf_payload = cand
                break
        self.assertIsNotNone(adler_lf_payload)
        no_eol_lf_pdf = (
            b"%%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length %d >>\nstream\n%sendstream\nendobj\n"
            % (len(adler_lf_payload), adler_lf_payload)
        )
        check_pdf_decompression_bounds(no_eol_lf_pdf, max_stream_bytes=64 * 1024, max_total_bytes=128 * 1024)

        # 1b. Docker OOM kill (exit 137) maps to permanent PdfContentError (zero retries)
        from parser_sandbox import DockerDocumentParser, PdfContentError
        fake_child = Mock()
        fake_child.__enter__ = Mock(return_value=fake_child)
        fake_child.__exit__ = Mock(return_value=False)
        fake_child.stdout.read.return_value = b""
        fake_child.wait.return_value = 137
        fake_child.communicate.return_value = (b"", b"")
        fake_child.poll.return_value = 0
        parser = DockerDocumentParser("test-parser")
        with patch("parser_sandbox.subprocess.Popen", return_value=fake_child):
            with self.assertRaises(PdfContentError):
                parser.run(["docker"], "oom-test", io.BytesIO(b""), {})

        # 2. Oversized image exceeds 20-megapixel limit
        with patch("extract_document.MAX_IMAGE_PIXELS", 100):
            with example_image() as image:
                stream = io.BytesIO()
                image.save(stream, format="PNG")
            with self.assertRaisesRegex(ValueError, "20-megapixel"):
                extract_passages(stream.getvalue(), "image/png")

        # 3. PDF exceeding 500-page limit rejected cleanly
        over_limit = MAX_PAGES + 1
        kids = b" ".join(b"%d 0 R" % (i + 3) for i in range(over_limit))
        objs = [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [%s] /Count %d /MediaBox [0 0 100 100] >>" % (kids, over_limit),
            *[b"<< /Type /Page /Parent 2 0 R >>" for _ in range(over_limit)],
        ]
        with self.assertRaisesRegex(ValueError, "500-page"):
            extract_passages(make_pdf(objs))

    def test_t61_upright_orientation_vision_hooks_vector_batching_and_negative_cases(self):
        from extract_document import normalize_image_orientation_upright as container_normalize_upright
        from index_pdf import (
            PdfLeaseLost,
            PdfSourceUnavailable,
            SupabaseIndexer,
            batch_staged_payloads,
            build_vision_page_index_hooks,
            normalize_image_orientation_upright as host_normalize_upright,
            validate_signed_storage_url,
        )

        # 1. Host supervisor refuses in-process Pillow decoding of untrusted student images (X-c4340a3ec9)
        img = Image.new("RGB", (120, 60), color=(240, 240, 240))
        exif = img.getexif()
        exif[274] = 6  # Rotate 90 CW -> upright dimensions become (60, 120)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", exif=exif.tobytes())
        with self.assertRaisesRegex(RuntimeError, "host_in_process_image_decode_forbidden"):
            host_normalize_upright(buf.getvalue())

        # Isolated container normalizer (extract_document.py) normalizes EXIF-rotated photo to upright PNG
        norm = container_normalize_upright(buf.getvalue())
        self.assertTrue(norm["orientation_normalized"])
        self.assertEqual(norm["original_orientation"], 6)
        self.assertEqual((norm["width"], norm["height"]), (60, 120))
        self.assertEqual(norm["coordinate_system"], "top_left_rotated_normalized")
        self.assertEqual(len(norm["sha256"]), 64)

        # 2. Vision Page-Index & 2048d visual embedding hooks emit ONLY for scan_ocr/uncertain pages within budget
        pages = [
            {"page": 1, "quality_state": "native", "representation_id": "r1", "page_digest": "a" * 64},
            {"page": 2, "quality_state": "scan_ocr", "representation_id": "r2", "page_digest": "b" * 64},
            {"page": 3, "quality_state": "uncertain", "representation_id": "r3", "page_digest": "c" * 64},
            {"page": 4, "quality_state": "scan_ocr", "representation_id": "r4", "page_digest": "d" * 64},
        ]
        hooks = build_vision_page_index_hooks(
            pages,
            owner_budget_remaining_micro_usd=650,
            enable_visual_embeddings=True,
        )
        # Cost per page = 250 + 60 = 310 -> fits 2 pages (pages 2 and 3), skips page 4 for budget, ignores native page 1
        self.assertEqual([j["page"] for j in hooks["jobs"]], [2, 3])
        self.assertTrue(all(j["index_only_non_authoritative"] is True for j in hooks["jobs"]))
        self.assertTrue(all(j["visual_embedding_dims"] == 2048 for j in hooks["jobs"]))
        self.assertEqual(hooks["skipped_due_to_budget"], 1)
        self.assertEqual(hooks["estimated_total_micro_usd"], 620)

        # 3. Staged vector batching splits 2048d payloads strictly below max_batch_bytes (<10 MB)
        passages = [{"page": i + 1, "passage": f"Passage {i}"} for i in range(6)]
        vectors_2048 = [[0.1234567] * 2048 for _ in range(6)]
        batches = batch_staged_payloads(passages, vectors_2048, max_batch_bytes=50_000)
        self.assertGreaterEqual(len(batches), 2)
        self.assertEqual(sum(len(b["passages"]) for b in batches), 6)
        self.assertTrue(all(b["approx_bytes"] <= 50_000 for b in batches))

        # 4. Signed storage URL validation rejects foreign origins, plaintext HTTP remote, credentials & bad paths
        self.assertEqual(
            validate_signed_storage_url(
                "https://proj.supabase.co/storage/v1/object/sign/study-documents/doc.pdf?token=abc",
                "https://proj.supabase.co",
            ),
            "https://proj.supabase.co/storage/v1/object/sign/study-documents/doc.pdf?token=abc",
        )
        for bad_url in [
            "https://evil.example/storage/v1/object/sign/study-documents/doc.pdf",
            "http://proj.supabase.co/storage/v1/object/sign/study-documents/doc.pdf",
            "https://user:pass@proj.supabase.co/storage/v1/object/sign/study-documents/doc.pdf",
            "https://proj.supabase.co/rest/v1/documents",
            # S6-R1-F3: path traversal, percent-encoded dot segments, backslashes & fragments blocked
            "https://proj.supabase.co/storage/v1/object/../../../rest/v1/documents",
            "https://proj.supabase.co/storage/v1/object/%2e%2e/%2e%2e/rest/v1/documents",
            "https://proj.supabase.co/storage/v1/object/sign\\..\\rest",
            "https://proj.supabase.co/storage/v1/object/sign/study-documents/doc.pdf#frag",
        ]:
            with self.assertRaises(ValueError):
                validate_signed_storage_url(bad_url, "https://proj.supabase.co")

        # S6-R1-F2: container normalize_image_orientation_upright enforces MAX_IMAGE_PIXELS & composites transparent PNGs onto white
        rgba = Image.new("RGBA", (20, 20), (0, 0, 0, 0))
        rgba.putpixel((5, 5), (0, 0, 0, 255))
        rgba_buf = io.BytesIO()
        rgba.save(rgba_buf, format="PNG")
        norm_rgba = container_normalize_upright(rgba_buf.getvalue())
        with Image.open(io.BytesIO(norm_rgba["bytes"])) as rendered:
            # Transparent corner becomes white (255,255,255), NOT black; black ink pixel stays (0,0,0)!
            self.assertEqual(rendered.getpixel((0, 0)), (255, 255, 255))
            self.assertEqual(rendered.getpixel((5, 5)), (0, 0, 0))

        with patch("extract_document.MAX_IMAGE_PIXELS", 100):
            with self.assertRaisesRegex(ValueError, "decompression safety limit"):
                container_normalize_upright(rgba_buf.getvalue())

        # 5. Storage replacement during index raises PdfSourceUnavailable; delete-during-index lease loss raises PdfLeaseLost
        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock(return_value={"passages": [], "pages": []}))
        indexer.request = Mock(return_value=json.dumps([{
            "storage_object_id": "obj-1",
            "storage_version": "v2-replaced",
            "storage_path": "u/doc.pdf",
            "mime_type": "application/pdf",
        }]).encode("utf-8"))
        with self.assertRaises(PdfSourceUnavailable):
            indexer.index_document(
                "18200000-0000-4000-8000-000000000001",
                job={"job_id": 1, "attempt": 1, "storage_object_id": "obj-1", "storage_version": "v1"},
            )

        # Delete-during-index (renew_job returns false) raises PdfLeaseLost before publish
        indexer2 = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock(return_value={"passages": [], "pages": []}))
        indexer2.request = Mock(side_effect=[
            json.dumps([{
                "storage_object_id": "obj-1",
                "storage_version": "v1",
                "storage_path": "u/doc.pdf",
                "mime_type": "application/pdf",
            }]).encode("utf-8"),
            b"%PDF-1.4\n%%EOF",
            b"false",  # renew_pdf_index_job returns false after delete!
        ])
        with self.assertRaises(PdfLeaseLost):
            indexer2.index_document(
                "18200000-0000-4000-8000-000000000001",
                job={"job_id": 2, "attempt": 1, "storage_object_id": "obj-1", "storage_version": "v1"},
            )

    def test_j3_worker_observability_redacts_secrets_tracks_retries_and_emits_recovery(self):
        import threading
        from urllib.error import HTTPError, URLError
        from index_pdf import (
            SupabaseHttpError,
            SupabaseIndexer,
            classify_worker_exception,
            classify_worker_outcome,
            log_worker_event,
            process_next_job,
            run_worker,
        )

        # 1. Bounded exception classification preserves HTTP status codes across SupabaseIndexer.request()
        #    and classifies URLError(TimeoutError) as timeout rather than connection_error.
        indexer_http = SupabaseIndexer("http://127.0.0.1:55421", "test-key", extractor=Mock())
        indexer_http.opener = Mock()
        for status_code, expected_code, expected_outcome in [
            (503, "http_5xx", "unavailable"),
            (401, "http_401", "denied"),
            (429, "http_429", "denied"),
        ]:
            indexer_http.opener.open.side_effect = HTTPError(
                "https://proj.supabase.co/rest/v1/rpc/claim_pdf_index_job_v2?apikey=sb_secret",
                status_code,
                "alice@example.com",
                {},
                None,
            )
            with self.assertRaises(SupabaseHttpError) as ctx:
                indexer_http.request("/rest/v1/rpc/claim_pdf_index_job_v2", payload={})
            self.assertIsInstance(ctx.exception, ValueError)
            code = classify_worker_exception(ctx.exception)
            self.assertEqual(code, expected_code)
            self.assertEqual(classify_worker_outcome(code), expected_outcome)

        url_timeout = URLError(TimeoutError("connect timed out"))
        self.assertEqual(classify_worker_exception(url_timeout), "timeout")
        self.assertEqual(classify_worker_outcome("timeout"), "timeout")
        self.assertEqual(classify_worker_exception(OSError("connection reset")), "connection_error")
        self.assertEqual(classify_worker_exception(ValueError("bad payload")), "invalid_response")

        # 2. log_worker_event strips unknown/PII keys and unsafe values
        buf = io.StringIO()
        log_worker_event(
            "pdf_worker_poll_error",
            stream=buf,
            worker_id="worker-1",
            outcome="unavailable",
            error_code="http_5xx",
            detail="https://proj.supabase.co?token=secret alice@example.com",
            correlation_id="Bearer sk-secret-value",
        )
        logged = json.loads(buf.getvalue().strip())
        self.assertEqual(logged["event"], "pdf_worker_poll_error")
        self.assertEqual(logged["error_code"], "http_5xx")
        self.assertNotIn("detail", logged)
        self.assertNotIn("correlation_id", logged)
        self.assertNotIn("secret", buf.getvalue())
        self.assertNotIn("alice@example.com", buf.getvalue())

        # 3. process_next_job records correlation_id, retry_total, and queue_wait_ms
        fake_indexer = Mock()
        fake_indexer.claim_next_job.return_value = {
            "job_id": 42,
            "document_id": "18200000-0000-4000-8000-000000000042",
            "attempt": 3,
            "enqueued_at": "2026-12-20T00:00:00Z",
        }
        fake_indexer.index_document.return_value = 7
        out_buf = io.StringIO()
        with patch("sys.stdout", out_buf):
            result = process_next_job(fake_indexer, worker_id="worker-obs", heartbeat_interval=60.0)
        self.assertEqual(result["retry_total"], 2)
        self.assertEqual(result["outcome"], "published")
        self.assertTrue(result["correlation_id"])
        self.assertGreaterEqual(result["queue_wait_ms"], 0)
        job_log = json.loads(out_buf.getvalue().strip())
        self.assertEqual(job_log["event"], "pdf_job_completed")
        self.assertEqual(job_log["retry_total"], 2)
        self.assertEqual(job_log["correlation_id"], result["correlation_id"])

        # 4. run_worker emits bounded poll error (no raw exception text) then pdf_worker_recovered on next healthy poll
        stop_event = threading.Event()
        poll_indexer = Mock()
        calls = {"n": 0}

        def claim_side_effect():
            calls["n"] += 1
            if calls["n"] == 1:
                raise OSError("https://secret.supabase.co?apikey=sb_secret_123 alice@example.com")
            stop_event.set()
            return None

        poll_indexer.claim_next_job.side_effect = claim_side_effect
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        with patch("sys.stdout", stdout_buf), patch("sys.stderr", stderr_buf):
            run_worker(
                poll_indexer,
                once=False,
                worker_id="worker-recover",
                poll_seconds=0.01,
                max_backoff_seconds=0.02,
                heartbeat_interval=60.0,
                stop_event=stop_event,
                sleep_fn=lambda _s: None,
            )
        err_text = stderr_buf.getvalue()
        out_text = stdout_buf.getvalue()
        self.assertNotIn("sb_secret_123", err_text)
        self.assertNotIn("alice@example.com", err_text)
        err_event = json.loads(err_text.strip().splitlines()[0])
        self.assertEqual(err_event["event"], "pdf_worker_poll_error")
        self.assertEqual(err_event["outcome"], "unavailable")
        self.assertEqual(err_event["error_code"], "connection_error")
        out_events = [json.loads(line) for line in out_text.strip().splitlines() if line.strip()]
        recovered = [e for e in out_events if e.get("event") == "pdf_worker_recovered"]
        self.assertEqual(len(recovered), 1)
        self.assertEqual(recovered[0]["outcome"], "recovered")
        self.assertEqual(recovered[0]["previous_consecutive_errors"], 1)

    def test_stage2_job_lease_renewer_and_staged_batch_publish(self):
        import time
        from index_pdf import PdfLeaseLost, SupabaseIndexer

        # 1. _JobLeaseRenewer renews during slow extraction and surfaces PdfLeaseLost on exit
        def slow_extract(_bytes, _mime):
            time.sleep(0.08)
            return {"passages": [{"page_number": 1, "passage_number": 1, "passage": "x"}], "pages": []}

        indexer = SupabaseIndexer(
            "http://127.0.0.1:55421",
            "test-key",
            extractor=slow_extract,
            lease_renew_interval=0.02,
        )
        renew_calls = []

        def fake_request(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            if path.endswith("get_document_index_source"):
                return json.dumps([{
                    "storage_object_id": "obj-1",
                    "storage_version": "v1",
                    "storage_path": "u/doc.pdf",
                    "mime_type": "application/pdf",
                }]).encode("utf-8")
            if path.startswith("/storage/"):
                return b"%PDF-1.4\n%%EOF"
            if path.endswith("renew_pdf_index_job"):
                renew_calls.append(1)
                return b"true" if len(renew_calls) == 1 else b"false"
            return b"1"

        indexer.request = fake_request
        with self.assertRaises(PdfLeaseLost):
            indexer.index_document(
                "18200000-0000-4000-8000-000000000001",
                job={"job_id": 7, "attempt": 1, "storage_object_id": "obj-1", "storage_version": "v1"},
            )
        self.assertGreaterEqual(len(renew_calls), 2)

        # 2. Large passage payloads (>1.9 MB) automatically take staged batch path (stage_pdf_index_batch -> commit)
        big_passages = [
            {"page_number": 1, "passage_number": i + 1, "passage": "A" * 10_000}
            for i in range(210)
        ]
        staged_indexer = SupabaseIndexer(
            "http://127.0.0.1:55421",
            "test-key",
            extractor=Mock(return_value={"passages": big_passages, "pages": [{"page": 1}]}),
        )
        rpc_paths = []

        def fake_staged_request(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            rpc_paths.append(path)
            if path.endswith("get_document_index_source"):
                return json.dumps([{
                    "storage_object_id": "obj-2",
                    "storage_version": "v1",
                    "storage_path": "u/big.pdf",
                    "mime_type": "application/pdf",
                }]).encode("utf-8")
            if path.startswith("/storage/"):
                return b"%PDF-1.4\n%%EOF"
            if path.endswith("renew_pdf_index_job"):
                return b"true"
            if path.endswith("stage_pdf_index_batch"):
                return json.dumps(len(payload["p_passages"])).encode("utf-8")
            if path.endswith("commit_staged_pdf_evidence_job"):
                return b"210"
            raise AssertionError(f"Unexpected RPC path: {path}")

        staged_indexer.request = fake_staged_request
        result = staged_indexer.index_document(
            "18200000-0000-4000-8000-000000000002",
            job={"job_id": 8, "attempt": 1, "storage_object_id": "obj-2", "storage_version": "v1"},
        )
        self.assertEqual(result, 210)
        self.assertGreaterEqual(rpc_paths.count("/rest/v1/rpc/stage_pdf_index_batch"), 2)
        self.assertEqual(rpc_paths[-1], "/rest/v1/rpc/commit_staged_pdf_evidence_job")

    def test_stage2_slice22_v3_token_leases_abort_on_loss_and_rootless_docker_host(self):
        import threading
        import time
        from urllib.error import HTTPError
        from index_pdf import PdfLeaseLost, SupabaseIndexer
        from parser_sandbox import resolve_docker_host

        # 1. resolve_docker_host validates rootless/local sockets and rejects remote TCP or whitespace hosts
        with patch("parser_sandbox.os.name", "posix"):
            self.assertEqual(
                resolve_docker_host({"GETSTUDY_DOCKER_HOST": "unix:///run/user/1000/docker.sock"}),
                "unix:///run/user/1000/docker.sock",
            )
            with self.assertRaises(ValueError):
                resolve_docker_host({"GETSTUDY_DOCKER_HOST": "tcp://10.0.0.5:2375"})
            with self.assertRaises(ValueError):
                resolve_docker_host({"GETSTUDY_DOCKER_HOST": "unix:///tmp/bad socket.sock"})
        with patch("parser_sandbox.os.name", "nt"):
            self.assertEqual(
                resolve_docker_host({"GETSTUDY_DOCKER_HOST": "npipe:////./pipe/docker_engine"}),
                "npipe:////./pipe/docker_engine",
            )
            with self.assertRaises(ValueError):
                resolve_docker_host({"GETSTUDY_DOCKER_HOST": "tcp://10.0.0.5:2375"})

        # 2. claim_next_job uses claim_pdf_index_job_v3 with worker_id and falls back to v2 on 404
        from index_pdf import SupabaseHttpError
        v3_calls = []
        indexer = SupabaseIndexer("http://127.0.0.1:55421", "test-key")

        def fake_v3_claim(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            if path == "/rest/v1/rpc/is_pdf_ingestion_enabled":
                return b"true"
            v3_calls.append((path, payload))
            return json.dumps([{
                "job_id": 42,
                "attempt": 1,
                "document_id": "18200000-0000-4000-8000-000000000001",
                "storage_object_id": "obj-42",
                "storage_version": "v1",
                "lease_token": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            }]).encode("utf-8")

        indexer.request = fake_v3_claim
        claimed = indexer.claim_next_job(worker_id="worker-v3")
        self.assertEqual(claimed["lease_token"], "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        self.assertEqual(v3_calls[0][0], "/rest/v1/rpc/claim_pdf_index_job_v3")
        self.assertEqual(v3_calls[0][1]["p_worker_id"], "worker-v3")

        fallback_paths = []
        def fake_v3_404(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            if path == "/rest/v1/rpc/is_pdf_ingestion_enabled":
                return b"true"
            fallback_paths.append(path)
            if path.endswith("claim_pdf_index_job_v3"):
                raise SupabaseHttpError(404, "Not Found")
            return json.dumps([{"job_id": 43, "attempt": 1}]).encode("utf-8")

        indexer.request = fake_v3_404
        claimed_fb = indexer.claim_next_job(worker_id="worker-v3")
        self.assertEqual(claimed_fb["job_id"], 43)
        self.assertEqual(fallback_paths, ["/rest/v1/rpc/claim_pdf_index_job_v3", "/rest/v1/rpc/claim_pdf_index_job_v2"])

        # 3. Token-fenced jobs route renew/publish/finish through *_lease RPCs AND cancel extraction immediately on lease loss
        lease_token = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        seen_rpcs = []
        aborted_by_cancel_event = threading.Event()

        def cancellable_extract(_bytes, _mime, cancel_event=None):
            for _ in range(50):
                if cancel_event is not None and cancel_event.is_set():
                    aborted_by_cancel_event.set()
                    raise PdfLeaseLost("cancelled during extraction")
                time.sleep(0.01)
            return {"passages": [{"page_number": 1, "passage_number": 1, "passage": "late"}], "pages": [{"page": 1}]}

        cancel_indexer = SupabaseIndexer(
            "http://127.0.0.1:55421",
            "test-key",
            extractor=cancellable_extract,
            lease_renew_interval=0.02,
        )

        renew_attempts = {"n": 0}
        def fake_token_rpc(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            seen_rpcs.append((path, payload))
            if path.endswith("get_document_index_source"):
                return json.dumps([{
                    "storage_object_id": "obj-44",
                    "storage_version": "v1",
                    "storage_path": "u/doc.pdf",
                    "mime_type": "application/pdf",
                }]).encode("utf-8")
            if path.startswith("/storage/"):
                return b"%PDF-1.4\n%%EOF"
            if path.endswith("renew_pdf_index_lease"):
                renew_attempts["n"] += 1
                # First renewal (pre-extraction) succeeds; second (mid-extraction) signals lease loss
                return b"true" if renew_attempts["n"] == 1 else b"false"
            return b"1"

        cancel_indexer.request = fake_token_rpc
        with self.assertRaises(PdfLeaseLost):
            cancel_indexer.index_document(
                "18200000-0000-4000-8000-000000000001",
                job={
                    "job_id": 44,
                    "attempt": 1,
                    "storage_object_id": "obj-44",
                    "storage_version": "v1",
                    "lease_token": lease_token,
                },
            )
        self.assertTrue(aborted_by_cancel_event.is_set(), "lease loss must trigger cancel_event to abort extraction")
        renew_entries = [p for p in seen_rpcs if p[0] == "/rest/v1/rpc/renew_pdf_index_lease"]
        self.assertGreaterEqual(len(renew_entries), 1)
        self.assertEqual(renew_entries[0][1]["p_lease_token"], lease_token)
        # Verify no publish RPC was attempted after lease loss
        self.assertFalse(any("publish" in p[0] for p in seen_rpcs))


class IncrementalPageReuseTests(unittest.TestCase):
    def test_feature_flag_defaults_off_and_preserves_v1_publish_path(self):
        from index_pdf import is_page_reuse_enabled

        self.assertFalse(is_page_reuse_enabled({}))
        self.assertFalse(is_page_reuse_enabled({"GETSTUDY_PDF_PAGE_REUSE": "0"}))
        self.assertTrue(is_page_reuse_enabled({"GETSTUDY_PDF_PAGE_REUSE": "1"}))

        seen_rpcs = []
        pdf = example_pdf()

        def fake_extract(file_bytes, mime_type):
            return {
                "passages": [{"page_number": 2, "passage_number": 1, "passage": "Example 2: The matrix inverse is unique."}],
                "pages": [
                    {"page": 1, "width": 360.0, "height": 144.0, "rotation": 0, "regions": []},
                    {"page": 2, "width": 360.0, "height": 144.0, "rotation": 0, "regions": []},
                ],
            }

        with patch.dict(os.environ, {"GETSTUDY_PDF_PAGE_REUSE": ""}, clear=False):
            indexer = SupabaseIndexer("http://127.0.0.1:54321", "key", extractor=fake_extract)
        self.assertFalse(indexer.page_reuse_enabled)

        def fake_request(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            seen_rpcs.append(path)
            if path.endswith("get_document_index_source"):
                return json.dumps([{
                    "storage_object_id": "obj-1",
                    "storage_version": "v1",
                    "storage_path": "u/doc.pdf",
                    "mime_type": "application/pdf",
                }]).encode("utf-8")
            if path.startswith("/storage/"):
                return pdf
            if path.endswith("renew_pdf_index_lease"):
                return b"true"
            if path.endswith("publish_pdf_evidence_lease"):
                return b"1"
            raise AssertionError(f"Unexpected RPC when flag is off: {path}")

        indexer.request = fake_request
        count = indexer.index_document(
            "18200000-0000-4000-8000-000000000010",
            job={
                "job_id": 101,
                "attempt": 1,
                "storage_object_id": "obj-1",
                "storage_version": "v1",
                "lease_token": "22222222-2222-4222-8222-222222222222",
            },
        )
        self.assertEqual(count, 1)
        self.assertIn("/rest/v1/rpc/publish_pdf_evidence_lease", seen_rpcs)
        self.assertFalse(any("reuse" in p or "publish_pdf_evidence_lease_v2" in p for p in seen_rpcs))

    def test_digital_pdf_probe_completes_in_single_pass_and_preserves_destination_geometry(self):
        from extract_document import probe_ocr_or_extract

        pdf_a = figure_pdf(b"q 120 0 0 80 40 60 cm /Im0 Do Q", rotation=0)
        pdf_b = figure_pdf(b"q 120 0 0 80 180 60 cm /Im0 Do Q", rotation=90)

        res_a = probe_ocr_or_extract(pdf_a, "application/pdf")
        res_b = probe_ocr_or_extract(pdf_b, "application/pdf")
        self.assertEqual(res_a["mode"], "complete")
        self.assertEqual(res_b["mode"], "complete")
        self.assertEqual(res_a["ocr_artifacts"], [])
        self.assertEqual(res_a["passages"], res_b["passages"])
        # Same embedded text, different graph position & rotation -> destination geometry MUST differ!
        self.assertNotEqual(res_a["pages"], res_b["pages"])
        self.assertEqual(res_a["pages"][0]["rotation"], 0)
        self.assertEqual(res_b["pages"][0]["rotation"], 90)

    def test_ocr_reuse_skips_tesseract_on_exact_input_and_misses_on_1px_math_change(self):
        import extract_document as ed

        img1 = example_image()
        buf1 = io.BytesIO()
        img1.save(buf1, format="PNG")
        png1 = buf1.getvalue()

        # Subtle 1-pixel change (simulating changed minus sign / exponent / Arabic diacritic)
        img2 = img1.copy()
        img2.putpixel((10, 10), (0, 0, 0))
        buf2 = io.BytesIO()
        img2.save(buf2, format="PNG")
        png2 = buf2.getvalue()

        ocr_calls = {"n": 0}

        def fake_tesseract(_gray):
            ocr_calls["n"] += 1
            return "f(x) = -x^2 + 3"

        with patch.object(ed, "recognize_text", side_effect=fake_tesseract):
            artifacts_1 = []
            geom_1 = []
            passages_1 = ed.extract_passages(png1, "image/png", geometry=geom_1, ocr_artifacts=artifacts_1)
            self.assertEqual(ocr_calls["n"], 1)
            self.assertEqual(len(artifacts_1), 1)
            self.assertFalse(artifacts_1[0]["is_empty"])
            cached_sha = artifacts_1[0]["ocr_input_sha256"]

            # Exact identical OCR input -> cache HIT, zero Tesseract calls!
            artifacts_hit = []
            geom_hit = []
            passages_hit = ed.extract_passages(
                png1,
                "image/png",
                geometry=geom_hit,
                ocr_cache={cached_sha: artifacts_1[0]["ocr_text"]},
                ocr_artifacts=artifacts_hit,
            )
            self.assertEqual(ocr_calls["n"], 1, "cache hit must skip recognize_text completely")
            self.assertEqual(passages_hit, passages_1)
            self.assertEqual(geom_hit, geom_1)

            # 1-pixel modified image -> DIFFERENT input hash -> cache MISS -> invokes recognize_text!
            artifacts_miss = []
            ed.extract_passages(
                png2,
                "image/png",
                geometry=[],
                ocr_cache={cached_sha: artifacts_1[0]["ocr_text"]},
                ocr_artifacts=artifacts_miss,
            )
            self.assertEqual(ocr_calls["n"], 2, "1-pixel change must miss OCR cache and re-run OCR")
            self.assertNotEqual(artifacts_miss[0]["ocr_input_sha256"], cached_sha)

            # Explicitly empty cached OCR page still preserves textless-document rejection!
            with self.assertRaisesRegex(ValueError, "no extractable text"):
                ed.extract_passages(
                    png1,
                    "image/png",
                    geometry=[],
                    ocr_cache={cached_sha: ""},
                    ocr_artifacts=[],
                )
            self.assertEqual(ocr_calls["n"], 2, "empty cached OCR page must still skip recognize_text")

    def test_config_keys_are_independent_and_parser_validates_ocr_artifacts(self):
        from extract_document import build_ocr_config_key
        from index_pdf import build_embedding_config_key
        from parser_sandbox import read_ocr_probe, read_passages

        emb_before = build_embedding_config_key()
        ocr_fr = build_ocr_config_key("fra+eng")
        ocr_ar = build_ocr_config_key("fra+eng+ara")
        self.assertNotEqual(ocr_fr, ocr_ar)
        self.assertEqual(emb_before, build_embedding_config_key())

        bad_empty = json.dumps({
            "passages": [{"page_number": 1, "passage_number": 1, "passage": "ok"}],
            "pages": [{"page": 1, "width": 100, "height": 100, "rotation": 0, "regions": []}],
            "ocr_config_key": ocr_fr,
            "ocr_artifacts": [{"page_number": 1, "ocr_input_sha256": "a" * 64, "is_empty": True, "ocr_text": "not empty"}],
        }).encode("utf-8")
        with self.assertRaises(RuntimeError):
            read_passages(bad_empty, "application/pdf", include_pages=True, include_ocr_artifacts=True)

        bad_probe = json.dumps({
            "mode": "needs_ocr",
            "ocr_config_key": ocr_fr,
            "ocr_pages": [{"page": 1, "ocr_input_sha256": "not-hex"}],
        }).encode("utf-8")
        with self.assertRaises(RuntimeError):
            read_ocr_probe(bad_probe, "application/pdf")

    def test_embedding_reuse_validation_and_typed_reuse_invalidated_fresh_fallback(self):
        import math
        from index_pdf import passage_text_sha256

        unit_vec_a = [0.0] * 384
        unit_vec_a[0] = 1.0
        unit_vec_b = [0.0] * 384
        unit_vec_b[1] = 1.0
        corrupt_vec = [0.01] * 384  # norm ~ 0.196, invalid!

        p1 = "Passage Un reutilisable."
        p2 = "Passage Deux nouveau."
        p3 = "Passage Trois vecteur corrompu."
        h1, h2, h3 = passage_text_sha256(p1), passage_text_sha256(p2), passage_text_sha256(p3)
        src_doc_id = "11111111-1111-4111-8111-111111111111"
        src_gen_id = "22222222-2222-4222-8222-222222222222"

        embed_batches = []

        class FakeEmbedder:
            def embed_passages(self, texts):
                embed_batches.append(list(texts))
                return [unit_vec_b for _ in texts]

        extract_calls = []

        def fake_extract(file_bytes, mime_type, *, include_ocr_artifacts=False, ocr_cache=None):
            extract_calls.append({"include_ocr_artifacts": include_ocr_artifacts, "ocr_cache": ocr_cache})
            return {
                "passages": [
                    {"page_number": 1, "passage_number": 1, "passage": p1},
                    {"page_number": 1, "passage_number": 2, "passage": p2},
                    {"page_number": 1, "passage_number": 3, "passage": p3},
                ],
                "pages": [{"page": 1, "width": 360.0, "height": 240.0, "rotation": 0, "regions": []}],
                "ocr_config_key": "getstudy-pdfium-v2|langs=fra+eng|psm=3|edge=3500|dpi=200|tess=5",
                "ocr_artifacts": [],
            }

        indexer = SupabaseIndexer(
            "http://127.0.0.1:54321",
            "key",
            embedding_model=FakeEmbedder(),
            extractor=fake_extract,
            page_reuse_enabled=True,
        )

        publish_payloads = []
        renew_calls = {"n": 0}

        def fake_request(path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
            if path.endswith("get_document_index_source"):
                return json.dumps([{
                    "storage_object_id": "obj-reuse-1",
                    "storage_version": "v1",
                    "storage_path": "u/doc2.pdf",
                    "mime_type": "application/pdf",
                }]).encode("utf-8")
            if path.startswith("/storage/"):
                return b"%PDF-1.4\n%%EOF"
            if path.endswith("renew_pdf_index_lease"):
                renew_calls["n"] += 1
                return b"true"
            if path.endswith("lookup_pdf_embedding_reuse_lease"):
                # Return 1 valid cached vector (h1) + 1 corrupt non-unit vector (h3)
                return json.dumps([
                    {
                        "passage_sha256": h1,
                        "embedding_json": json.dumps(unit_vec_a),
                        "source_document_id": src_doc_id,
                        "source_artifact_generation": src_gen_id,
                    },
                    {
                        "passage_sha256": h3,
                        "embedding_json": json.dumps(corrupt_vec),
                        "source_document_id": src_doc_id,
                        "source_artifact_generation": src_gen_id,
                    },
                ]).encode("utf-8")
            if path.endswith("publish_pdf_evidence_lease_v2"):
                publish_payloads.append(payload)
                if len(publish_payloads) == 1:
                    # Simulate source document deleted mid-job -> typed reuse_invalidated rejection!
                    return json.dumps({
                        "status": "reuse_invalidated",
                        "invalidated_source_ids": [src_doc_id],
                        "indexed_count": None,
                    }).encode("utf-8")
                return json.dumps({
                    "status": "published",
                    "indexed_count": 3,
                    "artifact_generation": "33333333-3333-4333-8333-333333333333",
                }).encode("utf-8")
            raise AssertionError(f"Unexpected RPC: {path}")

        indexer.request = fake_request
        count = indexer.index_document(
            "18200000-0000-4000-8000-000000000020",
            job={
                "job_id": 202,
                "attempt": 1,
                "storage_object_id": "obj-reuse-1",
                "storage_version": "v1",
                "lease_token": "44444444-4444-4444-8444-444444444444",
            },
        )
        self.assertEqual(count, 3)
        self.assertEqual(len(publish_payloads), 2)
        # First attempt reused h1 (only embedded misses p2 and corrupt p3!) and sent exact provenance
        self.assertEqual(embed_batches[0], [p2, p3])
        self.assertEqual(
            publish_payloads[0]["p_reused_sources"],
            [{"source_document_id": src_doc_id, "source_artifact_generation": src_gen_id}],
        )
        self.assertEqual(publish_payloads[0]["p_embeddings"][0], unit_vec_a)
        # Second attempt (fresh fallback outside DB transaction) re-embedded ALL 3 passages with zero reused sources!
        self.assertEqual(embed_batches[1], [p1, p2, p3])
        self.assertEqual(publish_payloads[1]["p_reused_sources"], [])
        self.assertEqual(publish_payloads[1]["p_embeddings"][0], unit_vec_b)
        self.assertGreaterEqual(renew_calls["n"], 3, "lease must be renewed before fresh fallback")
        self.assertTrue(all(math.isclose(math.sqrt(sum(v * v for v in vec)), 1.0, abs_tol=0.05) for vec in publish_payloads[1]["p_embeddings"]))







