"""Run the document parser with a local Docker engine and a bytes-only interface."""

import json
import os
from queue import Empty, Queue
import re
import subprocess
import tempfile
from threading import Thread
import time
from uuid import uuid4

from document_types import (
    IMAGE_FORMATS, MAX_FILE_BYTES, MAX_PAGE_REGIONS, MAX_PAGES, MAX_PASSAGES, PAGE_REGION_KINDS,
    PASSAGE_CHARACTERS, PDF_MIME, crop_bounds,
)


EXTRACTION_TIMEOUT_SECONDS = 120
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
MINIMAL_DOCKER_ENV = {
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA",
}
PASSAGE_FIELDS = {"page_number", "passage_number", "passage", "extraction_method"}
REGION_COORDINATES = ("x0", "y0", "x1", "y1")
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
OCR_ARTIFACT_FIELDS = {"page_number", "ocr_input_sha256", "is_empty", "ocr_text"}
MAX_OCR_ARTIFACT_TEXT = 100_000


class PdfContentError(ValueError):
    pass


def validate_regions(regions):
    if not isinstance(regions, list) or len(regions) > MAX_PAGE_REGIONS:
        raise ValueError("page regions")
    for region in regions:
        if not isinstance(region, dict) or region.get("kind") not in PAGE_REGION_KINDS:
            raise ValueError("page region kind")
        crop_bounds([region.get(field) for field in REGION_COORDINATES])
        if "label" in region:
            label = region["label"]
            if not isinstance(label, str) or not 1 <= len(label) <= 80 or not label.strip() or not label.isprintable():
                raise ValueError("page region label")


def validate_ocr_artifacts(ocr_config_key, ocr_artifacts, page_limit):
    if (
        not isinstance(ocr_config_key, str)
        or not 1 <= len(ocr_config_key) <= 256
        or _CONTROL_CHAR_RE.search(ocr_config_key)
    ):
        raise ValueError("ocr config key")
    if not isinstance(ocr_artifacts, list) or len(ocr_artifacts) > page_limit:
        raise ValueError("ocr artifacts list")
    seen_pages = set()
    for item in ocr_artifacts:
        if not isinstance(item, dict) or item.keys() - OCR_ARTIFACT_FIELDS:
            raise ValueError("ocr artifact fields")
        page = item.get("page_number")
        sha = item.get("ocr_input_sha256")
        is_empty = item.get("is_empty")
        text = item.get("ocr_text")
        if type(page) is not int or not 1 <= page <= page_limit or page in seen_pages:
            raise ValueError("ocr artifact page")
        if not isinstance(sha, str) or not _SHA256_HEX_RE.match(sha):
            raise ValueError("ocr artifact sha256")
        if type(is_empty) is not bool:
            raise ValueError("ocr artifact is_empty")
        if not isinstance(text, str) or len(text) > MAX_OCR_ARTIFACT_TEXT or "\x00" in text:
            raise ValueError("ocr artifact text")
        if is_empty and text != "":
            raise ValueError("empty ocr artifact text")
        if not is_empty and not text.strip():
            raise ValueError("non-empty ocr artifact blank")
        seen_pages.add(page)


def read_passages(output, mime_type, *, include_pages=False, include_ocr_artifacts=False):
    # Treat the isolated parser's output as data from an untrusted boundary.
    try:
        result = json.loads(output)
        if (include_pages or include_ocr_artifacts) and not isinstance(result, dict):
            raise ValueError("parser envelope")
        if include_pages and (
            not isinstance(result.get("pages"), list)
            or not 1 <= len(result["pages"]) <= MAX_PAGES
        ):
            raise ValueError("page manifest")
        page_limit = MAX_PAGES if mime_type == PDF_MIME else 1
        if include_pages:
            pages = result["pages"]
            if len(pages) > page_limit:
                raise ValueError("page manifest count")
            for index, item in enumerate(pages, start=1):
                if not isinstance(item, dict) or type(item.get("page")) is not int or item["page"] != index:
                    raise ValueError("page manifest order")
                rotation = item.get("rotation")
                if type(rotation) is not int or rotation not in (0, 90, 180, 270):
                    raise ValueError("page rotation")
                for dimension in ("width", "height"):
                    size = item.get(dimension)
                    if type(size) not in (int, float) or not 0.01 <= size <= 100000:
                        raise ValueError("page dimensions")
                validate_regions(item.get("regions"))
            page_limit = len(pages)
        passages = result.get("passages") if (include_pages or include_ocr_artifacts) else result
        if not isinstance(passages, list) or not 1 <= len(passages) <= MAX_PASSAGES:
            raise ValueError("passage count")
        references = set()
        for row in passages:
            if not isinstance(row, dict) or row.keys() - PASSAGE_FIELDS:
                raise ValueError("passage fields")
            page = row.get("page_number")
            ordinal = row.get("passage_number")
            excerpt = row.get("passage")
            if type(page) is not int or not 1 <= page <= page_limit:
                raise ValueError("page number")
            if type(ordinal) is not int or not 1 <= ordinal <= MAX_PASSAGES or (page, ordinal) in references:
                raise ValueError("passage number")
            if not isinstance(excerpt, str) or not 1 <= len(excerpt) <= PASSAGE_CHARACTERS or not excerpt.strip() or "\x00" in excerpt:
                raise ValueError("passage text")
            excerpt.encode("utf-8")
            if row.get("extraction_method", "embedded_text") not in ("embedded_text", "ocr"):
                raise ValueError("extraction method")
            references.add((page, ordinal))
        if include_ocr_artifacts:
            validate_ocr_artifacts(result.get("ocr_config_key"), result.get("ocr_artifacts"), page_limit)
    except (ValueError, RecursionError) as exc:
        raise RuntimeError("Invalid sandbox output") from exc
    return result


def read_ocr_probe(output, mime_type):
    try:
        result = json.loads(output)
        if not isinstance(result, dict):
            raise ValueError("probe envelope")
        mode = result.get("mode")
        if mode == "complete":
            validated = read_passages(output, mime_type, include_pages=True, include_ocr_artifacts=True)
            return validated
        if mode != "needs_ocr":
            raise ValueError("probe mode")
        ocr_config_key = result.get("ocr_config_key")
        if (
            not isinstance(ocr_config_key, str)
            or not 1 <= len(ocr_config_key) <= 256
            or _CONTROL_CHAR_RE.search(ocr_config_key)
        ):
            raise ValueError("probe ocr_config_key")
        ocr_pages = result.get("ocr_pages")
        page_limit = MAX_PAGES if mime_type == PDF_MIME else 1
        if not isinstance(ocr_pages, list) or not 1 <= len(ocr_pages) <= page_limit:
            raise ValueError("probe ocr_pages")
        seen = set()
        for item in ocr_pages:
            if not isinstance(item, dict) or set(item.keys()) != {"page", "ocr_input_sha256"}:
                raise ValueError("probe page fields")
            page = item["page"]
            sha = item["ocr_input_sha256"]
            if type(page) is not int or not 1 <= page <= page_limit or page in seen:
                raise ValueError("probe page number")
            if not isinstance(sha, str) or not _SHA256_HEX_RE.match(sha):
                raise ValueError("probe sha256")
            seen.add(page)
        return result
    except (ValueError, RecursionError) as exc:
        raise RuntimeError("Invalid sandbox probe output") from exc


def resolve_docker_host(env=None):
    """Resolves a strictly local Docker socket (preferring rootless Docker on Linux — C09).

    Rejects remote TCP/HTTP/SSH hosts, whitespace, or control characters so untrusted
    config cannot redirect parser containers off-host.
    """
    source = env if env is not None else os.environ
    override = (source.get("GETSTUDY_DOCKER_HOST") or "").strip()
    if override:
        if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in override):
            raise ValueError("GETSTUDY_DOCKER_HOST contains invalid characters")
        if os.name == "nt":
            if not override.startswith("npipe:////./pipe/"):
                raise ValueError("GETSTUDY_DOCKER_HOST on Windows must be a local named pipe")
        else:
            if not override.startswith("unix:///"):
                raise ValueError("GETSTUDY_DOCKER_HOST on POSIX must be a local unix:/// socket (rootless Docker preferred)")
        return override

    if os.name == "nt":
        return "npipe:////./pipe/dockerDesktopLinuxEngine"

    xdg_runtime = (source.get("XDG_RUNTIME_DIR") or "").strip()
    if xdg_runtime and xdg_runtime.startswith("/"):
        rootless_sock = os.path.join(xdg_runtime, "docker.sock")
        if os.path.exists(rootless_sock):
            return f"unix://{rootless_sock}"
    return "unix:///var/run/docker.sock"


class DockerDocumentSandbox:
    def __init__(self, image, *, timeout):
        if not image or image.startswith("-") or any(char.isspace() for char in image):
            raise ValueError("GETSTUDY_PARSER_IMAGE must name a local Docker image")
        self.image = image
        self.timeout = timeout
        host = resolve_docker_host()
        self.docker = ["docker", "--host", host]
        self.env = {name: value for name, value in os.environ.items() if name.upper() in MINIMAL_DOCKER_ENV}

    def execute(self, file_bytes, script, arguments, *, env_args=(), mount_args=(), cancel_event=None):
        if len(file_bytes) > MAX_FILE_BYTES:
            raise PdfContentError("Document exceeds the upload size limit")

        name = f"getstudy-parser-{uuid4().hex}"
        # Omit --rm so we can inspect State.OOMKilled before explicit forced removal in finally (#16).
        command = [
            *self.docker, "run", "--pull=never", "--init", "--interactive",
            "--name", name, "--network=none", "--read-only", "--log-driver=none",
            "--user=65532:65532", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--memory=768m", "--memory-swap=768m", "--cpus=2", "--pids-limit=48",
            "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            *mount_args,
            *env_args,
            "--entrypoint", "/usr/bin/timeout", self.image, "--kill-after=2s", f"{self.timeout}s",
            "python", "-E", "-s", "-B", script, *arguments,
        ]
        # The CLI can inject proxy variables from the operator's Docker config.
        with tempfile.TemporaryFile() as source, tempfile.TemporaryDirectory() as docker_config:
            source.write(file_bytes)
            source.seek(0)
            env = {**self.env, "DOCKER_CONFIG": docker_config}
            if cancel_event is not None:
                return self.run(command, name, source, env, cancel_event=cancel_event)
            return self.run(command, name, source, env)

    def run(self, command, name, source, env, *, cancel_event=None):
        result = Queue(maxsize=1)
        deadline = time.monotonic() + self.timeout + 5
        with subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env) as child:
            def read_output():
                try:
                    result.put(child.stdout.read(MAX_OUTPUT_BYTES + 1))
                except OSError as exc:
                    result.put(exc)

            reader = Thread(target=read_output, daemon=True)
            reader.start()
            finished = False
            try:
                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        raise RuntimeError("Document parser aborted due to lost lease")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise Empty()
                    try:
                        output = result.get(timeout=min(0.25, remaining))
                        break
                    except Empty:
                        continue
                if isinstance(output, OSError):
                    raise RuntimeError("Could not read sandbox output") from output
                if len(output) > MAX_OUTPUT_BYTES:
                    raise RuntimeError("Sandbox output exceeds the byte limit")
                status = child.wait(timeout=max(0, deadline - time.monotonic()))
                finished = True
            except (Empty, subprocess.TimeoutExpired) as exc:
                raise RuntimeError("Document parser exceeded its deadline") from exc
            finally:
                if not finished:
                    child.kill()
                oom_killed = False
                if finished and status != 0 and status != 137:
                    try:
                        inspected = subprocess.run(
                            [*self.docker, "inspect", "--format", "{{.State.OOMKilled}}", name],
                            timeout=3,
                            check=False,
                            env=env,
                            capture_output=True,
                            text=True,
                        )
                        oom_killed = inspected.returncode == 0 and inspected.stdout.strip().lower() == "true"
                    except (OSError, subprocess.TimeoutExpired):
                        oom_killed = False
                try:
                    subprocess.run([*self.docker, "rm", "--force", name], timeout=5, check=False,
                                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except (OSError, subprocess.TimeoutExpired):
                    # The in-container deadline also applies if the supervisor disappears.
                    pass
                reader.join(timeout=5)

        if status == 2:
            raise PdfContentError("Document is unreadable or exceeds an extraction limit")
        if status == 137 or oom_killed:
            raise PdfContentError("Document parser exceeded its memory limit")
        if status == 124:
            raise PdfContentError("Document parser exceeded its time limit")
        if status:
            raise RuntimeError(f"Document parser sandbox exited with status {status}")
        return output


class DockerDocumentParser(DockerDocumentSandbox):
    def __init__(self, image, *, timeout=EXTRACTION_TIMEOUT_SECONDS, include_pages=False):
        super().__init__(image, timeout=timeout)
        self.include_pages = include_pages

    def probe_ocr(self, file_bytes, mime_type=PDF_MIME, *, cancel_event=None):
        if mime_type != PDF_MIME and mime_type not in IMAGE_FORMATS:
            raise PdfContentError("Unsupported document type")
        output = self.execute(
            file_bytes,
            "/app/extract_document.py",
            [mime_type, "--ocr-probe"],
            env_args=("--env", "GETSTUDY_OCR_LANGS=fra+eng+ara"),
            cancel_event=cancel_event,
        )
        return read_ocr_probe(output, mime_type)

    def __call__(
        self,
        file_bytes,
        mime_type=PDF_MIME,
        *,
        cancel_event=None,
        include_ocr_artifacts=False,
        ocr_cache=None,
    ):
        if mime_type != PDF_MIME and mime_type not in IMAGE_FORMATS:
            raise PdfContentError("Unsupported document type")
        arguments = [mime_type]
        if self.include_pages:
            arguments.append("--with-pages")
        if include_ocr_artifacts:
            arguments.append("--with-ocr-artifacts")
        if ocr_cache:
            with tempfile.TemporaryDirectory() as cache_dir:
                cache_path = os.path.join(cache_dir, "ocr_cache.json")
                with open(cache_path, "wb") as handle:
                    handle.write(json.dumps(ocr_cache, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
                os.chmod(cache_path, 0o644)
                arguments.extend(["--ocr-cache-file", "/run/ocr_cache.json"])
                output = self.execute(
                    file_bytes,
                    "/app/extract_document.py",
                    arguments,
                    env_args=("--env", "GETSTUDY_OCR_LANGS=fra+eng+ara"),
                    mount_args=("--mount", f"type=bind,source={cache_path},target=/run/ocr_cache.json,readonly"),
                    cancel_event=cancel_event,
                )
        else:
            output = self.execute(
                file_bytes,
                "/app/extract_document.py",
                arguments,
                env_args=("--env", "GETSTUDY_OCR_LANGS=fra+eng+ara"),
                cancel_event=cancel_event,
            )
        return read_passages(
            output,
            mime_type,
            include_pages=self.include_pages,
            include_ocr_artifacts=include_ocr_artifacts,
        )
