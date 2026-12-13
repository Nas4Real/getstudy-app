"""Local-only differential checks against the already-built GetStudy parser."""

import json
from pathlib import Path
import subprocess
import sys
import unittest

from fixture import PAGES, course_pdf


def run_worker(script, source):
    return subprocess.run(
        [sys.executable, "-I", "-B", Path(__file__).with_name(script)],
        input=source,
        capture_output=True,
        timeout=60,
    )


class VerifyNativeTest(unittest.TestCase):
    def test_two_native_parsers_differ_only_by_one_final_newline_per_page(self):
        source = course_pdf()
        baseline = run_worker("verify_native.py", source)
        self.assertEqual(baseline.returncode, 0, baseline.stderr)
        self.assertEqual(baseline.stderr, b"")
        result = json.loads(baseline.stdout.decode("utf-8"))
        self.assertEqual(set(result), {"parser", "pages", "geometry"})
        self.assertEqual(result["geometry"], [
            {"page": number, "width": 595, "height": 842, "rotation": 0, "regions": []}
            for number in range(1, 5)
        ])
        self.assertRegex(result["parser"], r"^pdfium-\d+")
        self.assertEqual(result["pages"], ["\n".join(lines) for lines in PAGES])

        candidate = run_worker("extract.py", source)
        self.assertEqual(candidate.returncode, 0, candidate.stderr)
        native = json.loads(candidate.stdout.decode("utf-8"))["pages"]
        self.assertEqual([p["text"] for p in native], [p + "\n" for p in result["pages"]])

    def test_any_other_input_is_rejected(self):
        result = run_worker("verify_native.py", course_pdf(PAGES[:3]))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr.strip(), b"verification_failed")

    def test_no_missing_duplicate_reordered_or_ocr_passages(self):
        from verify_native import checked_pages

        records = [
            {"page_number": i, "passage_number": 1, "passage": "\n".join(lines)}
            for i, lines in enumerate(PAGES, 1)
        ]
        for rows in (
            records[:-1],
            [records[0], *records[:-1]],
            records[::-1],
            [dict(records[0], extraction_method="ocr"), *records[1:]],
            [dict(records[0], passage="Exer\ncice 12"), *records[1:]],
        ):
            with self.subTest(rows=rows):
                with self.assertRaises(ValueError):
                    checked_pages(rows)


if __name__ == "__main__":
    unittest.main()
