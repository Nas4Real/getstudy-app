FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7

WORKDIR /app
COPY scientific-sandbox-requirements.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: --no-deps --require-hashes -r scientific-sandbox-requirements.txt

COPY scientific_sandbox.py ./
RUN chmod 0444 /app/scientific_sandbox.py

# Zero secrets, non-root nobody user (65534:65534), designed for --network none --read-only --cap-drop ALL
USER 65534:65534
ENTRYPOINT ["python", "-E", "-s", "-B", "/app/scientific_sandbox.py"]
