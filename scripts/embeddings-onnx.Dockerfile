# Stage 5 Selected Embedding Runtime (Arm C: Python / ONNX Runtime + Dual Preemptive Queues)
# Zero PyTorch in runtime image; verifies onnx-export-manifest.json, tokenizer files, ORT dylib SHA-256,
# and CycloneDX SBOM fail-closed on startup (H17).
FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 AS runtime

WORKDIR /app
COPY embeddings-onnx-requirements.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: -r embeddings-onnx-requirements.txt

COPY embedding_constants.py verify_onnx_artifact.py vercel_oidc_auth.py export_e5_onnx.py embedding_server_v2.py ./
RUN groupadd --gid 65532 getstudy \
    && useradd --uid 65532 --gid 65532 --create-home --shell /usr/sbin/nologin getstudy \
    && mkdir -p /models/onnx-bundle \
    && chown -R 65532:65532 /app /models

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HUB_OFFLINE=1 \
    GETSTUDY_ONNX_DIR=/models/onnx-bundle

USER 65532:65532
EXPOSE 8091

# Startup verifies bundle manifest + ORT dylib SHA-256 before serving traffic.
# Omits hardcoded --port so Vercel/platform-injected $PORT (e.g. 80) is honored (falls back to 8091).
ENTRYPOINT ["python", "-B", "/app/embedding_server_v2.py"]
CMD ["--backend", "onnx", "--onnx-dir", "/models/onnx-bundle", "--host", "0.0.0.0", "--threads", "2"]
