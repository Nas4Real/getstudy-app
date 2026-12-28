FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS worker

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-fra tesseract-ocr-ara \
    && rm -rf /var/lib/apt/lists/*
COPY pdf-indexer-requirements.txt .
RUN python -m pip install --no-cache-dir --only-binary=:all: --no-deps --require-hashes -r pdf-indexer-requirements.txt
COPY index_pdf.py embedding_constants.py extract_document.py document_http.py document_types.py parser_sandbox.py document_crop.py render_document_crop.py ./

ENV GETSTUDY_OCR_LANGS=eng+fra+ara
USER 65532:65532
ENTRYPOINT ["python", "-B", "/app/index_pdf.py"]
CMD ["--worker"]

FROM worker AS semantic
USER root
COPY pdf-semantic-requirements.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: --index-url https://download.pytorch.org/whl/cpu torch==2.10.0
RUN python -m pip install --no-cache-dir --only-binary=:all: -r pdf-semantic-requirements.txt
COPY serve_embeddings.py ./
RUN groupadd --gid 65532 getstudy && useradd --uid 65532 --gid 65532 --create-home --shell /usr/sbin/nologin getstudy
ENV HF_HOME=/models HF_HUB_OFFLINE=1 GETSTUDY_PDF_SEMANTIC=1
USER 65532:65532

FROM worker AS default
