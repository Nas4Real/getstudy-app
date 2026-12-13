"""Write a deterministic French course PDF for local integration tests."""

import io
import sys

from reportlab.pdfgen.canvas import Canvas


PAGES = (
    ("Exercice 12", "La photosynthèse transforme la lumière en énergie chimique."),
    ("Exercice 12a", "La dérivée mesure le taux de variation instantané."),
    ("Exercice 12.1", "La gravitation attire les corps massifs."),
    ("Exercice 12.10", "La résistance électrique limite le courant."),
)


def course_pdf(pages=PAGES) -> bytes:
    data = io.BytesIO()
    pdf = Canvas(data, invariant=1, pagesize=(595, 842), pageCompression=1)
    for lines in pages:
        for index, line in enumerate(lines):
            pdf.drawString(54, 760 - index * 24, line)
        pdf.showPage()
    pdf.save()
    return data.getvalue()


if __name__ == "__main__":
    sys.stdout.buffer.write(course_pdf())
