"""Exercise the single-document CLI boundary using generated PDFs only."""

import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest

from pypdf import PdfWriter
from pypdf.constants import PageLabelStyle
from reportlab.pdfgen.canvas import Canvas

from fixture import PAGES, course_pdf


def run_parser(data):
    return subprocess.run(
        [sys.executable, "-B", Path(__file__).with_name("extract.py")],
        input=data,
        capture_output=True,
        timeout=15,
    )


def rewritten_pdf(configure):
    writer = PdfWriter(clone_from=io.BytesIO(course_pdf()))
    configure(writer)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def single_page(draw):
    out = io.BytesIO()
    pdf = Canvas(out, invariant=1, pageCompression=1)
    draw(pdf)
    pdf.save()
    return out.getvalue()


class ExtractTest(unittest.TestCase):
    def extract(self, data):
        result = run_parser(data)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        packet = json.loads(result.stdout.decode("utf-8"))
        self.assertEqual(set(packet), {"sha256", "parser", "pages"})
        self.assertEqual(packet["sha256"], hashlib.sha256(data).hexdigest())
        self.assertRegex(packet["parser"], r"^pypdf-\d+\.\d+\.\d+")
        return packet["pages"]

    def assert_rejected(self, data):
        result = run_parser(data)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr.strip(), b"pdf_rejected")

    def test_french_text_and_source_digest(self):
        payload = course_pdf()
        self.assertEqual(payload, course_pdf())
        pages = self.extract(payload)
        self.assertEqual(len(pages), 4)
        for number, lines in enumerate(PAGES, 1):
            self.assertEqual(pages[number - 1], {
                "page": number,
                "text": "\n".join(lines) + "\n",
                "quality": "native",
                "label": None,
            })

    def test_blank_page_keeps_physical_position(self):
        pages = self.extract(course_pdf([PAGES[0], (), PAGES[1]]))
        self.assertEqual(pages[1], {
            "page": 2, "quality": "unsupported", "text": "", "label": None,
        })
        self.assertEqual(pages[2]["page"], 3)

    def test_declared_labels_are_separate_from_page_number(self):
        payload = rewritten_pdf(
            lambda writer: writer.set_page_label(0, 3, PageLabelStyle.LOWERCASE_ROMAN)
        )
        pages = self.extract(payload)
        self.assertEqual([(p["page"], p["label"]) for p in pages],
                         [(1, "i"), (2, "ii"), (3, "iii"), (4, "iv")])

    def test_invisible_text_layer_is_not_quotable(self):
        def hidden_text(pdf):
            layer = pdf.beginText(54, 760)
            layer.setTextRenderMode(3)
            layer.textLine("A hidden or unverified OCR layer.")
            pdf.drawText(layer)

        self.assertEqual(self.extract(single_page(hidden_text)), [{
            "page": 1, "quality": "unsupported", "text": "", "label": None,
        }])

    def test_compressed_stream_has_separate_decoded_limit(self):
        data = single_page(lambda pdf: pdf.addLiteral("%" + " " * (4 * 1024 * 1024)))
        self.assertLess(len(data), 5 * 1024 * 1024)
        self.assert_rejected(data)

    def test_encrypted_or_active_content(self):
        for configure in (
            lambda writer: writer.encrypt("secret"),
            lambda writer: writer.add_js("void(0)"),
            lambda writer: writer.add_attachment("notes.txt", b"test"),
        ):
            with self.subTest(configure=configure):
                self.assert_rejected(rewritten_pdf(configure))

    def test_invalid_input_releases_no_content(self):
        payload = course_pdf()
        for data in (
            b"not a PDF",
            payload[:-8],
            payload + b"private text",
            b"%PDF-1.4\nprivate text\n%%EOF",
            b"x" * (5 * 1024 * 1024 + 1),
        ):
            with self.subTest(size=len(data)):
                self.assert_rejected(data)

    def test_resource_caps_reject_instead_of_truncating(self):
        for pages in (
            [()] * 101,
            [("a" * 100_001,)],
            [("b" * 90_000,)] * 6,
        ):
            with self.subTest(page_count=len(pages)):
                self.assert_rejected(course_pdf(pages))


if __name__ == "__main__":
    unittest.main()
