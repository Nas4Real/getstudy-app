"""Evaluate retrieval against the local GetStudy Auth, Storage, and index queue."""

import argparse
import io
import json
import os
import subprocess
import sys
import time
import unicodedata
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, build_opener
from uuid import UUID, uuid4

from PIL import Image, ImageDraw, ImageFont

from index_pdf import RejectRedirects, SupabaseIndexer, embed_text, load_embedding_model, process_next_job
from test_index_pdf import make_pdf


ORIGIN = "http://127.0.0.1:55421"
BUCKET = "/storage/v1/object/study-documents"
DATABASE = ["docker", "exec", "supabase_db_GetStudy", "psql", "-U", "postgres", "-d", "postgres", "-AtX", "-v", "ON_ERROR_STOP=1"]


def request(key, method, path, body=None, *, token=None, mime="application/json", representation=False):
    headers = {"apikey": key}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = mime
        if mime == "application/json":
            body = json.dumps(body).encode()
    if representation:
        headers["Prefer"] = "return=representation"
    try:
        with build_opener(RejectRedirects()).open(Request(ORIGIN + path, body, headers, method=method), timeout=30) as response:
            data = response.read()
    except HTTPError as exc:
        code = exc.code
        exc.close()
        raise RuntimeError(f"Local Supabase rejected {method} {path.split('?')[0]} (HTTP {code})") from None
    return json.loads(data) if data else None


def sql(statement):
    return subprocess.run([*DATABASE, "-c", statement], capture_output=True, text=True,
                          timeout=30, check=True).stdout.splitlines()


def queued_documents():
    return sql("select message->>'document_id' from pgmq.q_getstudy_pdf_index order by msg_id")


def fixture_file(document):
    pages = document["pages"]
    if document["format"] == "jpeg":
        with Image.new("RGB", (1300, 300), "#eeeeee") as image, io.BytesIO() as output:
            canvas = ImageDraw.Draw(image)
            font = ImageFont.load_default(size=44)
            for i, line in enumerate(pages[0]):
                canvas.text((60, 55 + i * 68), line, fill="#333333", font=font)
            with image.rotate(1.2, fillcolor="#eeeeee") as scan:
                scan.save(output, format="JPEG", quality=60)
            return output.getvalue(), ".jpg", "image/jpeg"

    page_ids = " ".join(f"{4 + i * 2} 0 R" for i in range(len(pages)))
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{page_ids}] /Count {len(pages)} /MediaBox [0 0 650 800] >>".encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ]
    for i, lines in enumerate(pages):
        stream_id = 5 + i * 2
        objects.append(f"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /Contents {stream_id} 0 R >>".encode())
        chunks = []
        for row, line in enumerate(lines):
            x, y = (350, 740 - (row - 2) * 35) if document["format"] == "columns" and row >= 2 else (45, 740 - row * 35)
            encoded = line.encode("cp1252").hex()
            chunks.append(f"BT /F1 15 Tf {x} {y} Td <{encoded}> Tj ET")
        stream = "\n".join(chunks).encode()
        objects.append(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream))
    return make_pdf(objects), ".pdf", "application/pdf"


def normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).replace("’", "'").casefold().split())


def match_rank(rows, document_id, case):
    excerpt = normalized(case["excerpt"])
    for rank, row in enumerate(rows, 1):
        if (row["document_id"] == document_id and row["page_number"] == case["page"]
                and excerpt in normalized(row["passage"])):
            return rank
    return None


def character_errors(expected, actual):
    previous = list(range(len(actual) + 1))
    for i, source in enumerate(expected, 1):
        current = [i]
        for j, output in enumerate(actual, 1):
            current.append(min(previous[j] + 1, current[-1] + 1, previous[j - 1] + (source != output)))
        previous = current
    return previous[-1]


def cleanup(admin, public_key, uploads, accounts):
    failures = []

    def attempt(operation, *args, **kwargs):
        try:
            operation(*args, **kwargs)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as exc:
            failures.append(str(exc))

    for document_id, token, storage_path in uploads:
        attempt(admin, "DELETE", BUCKET, {"prefixes": [storage_path]})
        attempt(request, public_key, "DELETE", f"/rest/v1/documents?id=eq.{document_id}", token=token)
    if uploads:
        # Document IDs came from UUID validation during fixture creation.
        document_ids = ", ".join(f"'{document_id}'" for document_id, _, _ in uploads)
        predicate = f"where message->>'document_id' in ({document_ids})"
        attempt(sql, f"select pgmq.delete('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index {predicate}")
        attempt(sql, f"delete from pgmq.a_getstudy_pdf_index {predicate}")
    for account_id in reversed(accounts):
        attempt(admin, "DELETE", "/auth/v1/admin/users/" + account_id)
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--semantic", action="store_true", help="Also evaluate hybrid search using the pinned offline E5 model")
    parser.add_argument("--split", choices=("baseline", "held-out"), default="baseline")
    args = parser.parse_args()
    if os.environ.get("SUPABASE_URL") != ORIGIN:
        raise SystemExit(f"This evaluation requires the disposable local stack at {ORIGIN}")
    if queued_documents():
        raise SystemExit("Start with an empty local index queue and pause other local indexing workers")

    os.environ.setdefault("GETSTUDY_OCR_LANGS", "fra+eng")
    public_key = os.environ["SUPABASE_PUBLISHABLE_KEY"]
    service_key = os.environ["SUPABASE_INDEXER_KEY"]
    admin_token = None if service_key.startswith("sb_") else service_key
    model = load_embedding_model() if args.semantic else None
    indexer = SupabaseIndexer(ORIGIN, service_key, embedding_model=model)
    data = json.loads(Path(__file__).with_name("rag-evaluation-cases.json").read_text(encoding="utf-8"))
    accounts, documents = {}, {}
    created_accounts, uploads = [], []

    def admin(method, path, body=None):
        return request(service_key, method, path, body, token=admin_token)

    def search(token, chapter, query, *, document_id=None, embedding=None):
        params = {"p_chapter_id": chapter, "p_query": query, "p_document_id": document_id, "p_limit": 10}
        if embedding is not None:
            params["p_embedding"] = json.dumps(embedding, separators=(",", ":"))
        return request(public_key, "POST", "/rest/v1/rpc/search_chapter_document_passages", params, token=token)

    try:
        for role in ("student", "other"):
            email, password = f"rag-{uuid4().hex}@example.com", uuid4().hex + "aA9!"
            user = admin("POST", "/auth/v1/admin/users", {"email": email, "password": password, "email_confirm": True})
            created_accounts.append(str(UUID(user["id"])))
            session = request(public_key, "POST", "/auth/v1/token?grant_type=password", {"email": email, "password": password})
            token = session["access_token"]
            subject, = request(public_key, "POST", "/rest/v1/subjects", {"name": "Sciences", "color": "#06b6d4"}, token=token, representation=True)
            chapter, = request(public_key, "POST", "/rest/v1/chapters", {"subject_id": subject["id"], "number": 1, "title": "Cours et exercices"}, token=token, representation=True)
            accounts[role] = token, chapter["id"]

        upload_started = time.perf_counter()
        for fixture in data["documents"]:
            token, chapter = accounts[fixture.get("account", "student")]
            content, extension, mime = fixture_file(fixture)
            row, = request(public_key, "POST", "/rest/v1/documents", {
                "title": fixture["title"], "file_name": fixture["key"] + extension, "category": "course_notes",
            }, token=token, representation=True)
            documents[fixture["key"]] = str(UUID(row["id"]))
            uploads.append((documents[fixture["key"]], token, row["storage_path"]))
            request(public_key, "POST", BUCKET + "/" + quote(row["storage_path"], safe="/"), content, token=token, mime=mime)
            request(public_key, "POST", "/rest/v1/chapter_documents", {"document_id": row["id"], "chapter_id": chapter}, token=token)

        if sorted(queued_documents()) != sorted(documents.values()):
            raise RuntimeError("The queued jobs must match the uploaded fixtures")
        for _ in documents:
            if not process_next_job(indexer):
                raise RuntimeError("A queued evaluation upload was not processed")
        if queued_documents():
            raise RuntimeError("The evaluation jobs did not finish")

        duration = time.perf_counter() - upload_started
        for fixture in data["documents"]:
            token, _ = accounts[fixture.get("account", "student")]
            document_id = documents[fixture["key"]]
            fields = "passage,extraction_method" if model is None else "passage,extraction_method,embedding"
            rows = request(public_key, "GET", f"/rest/v1/document_pdf_passages?select={fields}"
                           f"&document_id=eq.{document_id}&order=page_number,passage_number", token=token)
            if not rows or (model is not None and any(row["embedding"] is None for row in rows)):
                raise AssertionError(f"Fixture {fixture['key']} did not publish the expected passages or embeddings")
            if fixture["format"] == "pdf":
                continue
            expected = normalized(" ".join(fixture["pages"][0]))
            actual = normalized(" ".join(row["passage"] for row in rows))
            print(json.dumps({"fixture": fixture["key"], "reference_characters": len(expected),
                              "character_errors": character_errors(expected, actual),
                              "methods": sorted({row["extraction_method"] for row in rows})}))
            if fixture["format"] == "jpeg" and any(row["extraction_method"] != "ocr" for row in rows):
                raise AssertionError("The JPEG did not reach the OCR path")
        print(f"Uploaded and indexed {len(documents)} fixtures in {duration:.2f}s")

        token, chapter = accounts["student"]
        other_token, other_chapter = accounts["other"]
        private_id = documents["private"]
        private_source = {"page": 1, "excerpt": "Le mot témoin privé est lumivoltaïque."}
        if not match_rank(search(other_token, other_chapter, "lumivoltaïque"), private_id, private_source):
            raise AssertionError("The private fixture was unavailable to its owner")
        if search(token, other_chapter, "lumivoltaïque") or search(token, chapter, "lumivoltaïque", document_id=private_id):
            raise AssertionError("A student could retrieve the other account's source")

        selected = [case for case in data["queries"] if case["split"] == args.split]
        for mode in (("keyword", "hybrid") if model is not None else ("keyword",)):
            first = found = total = 0
            for case in selected:
                started = time.perf_counter()
                query_vector = embed_text(model, [case["question"]], "query: ")[0] if mode == "hybrid" else None
                rows = search(token, chapter, case["search"], embedding=query_vector)
                search_ms = (time.perf_counter() - started) * 1000
                if any(row["document_id"] == documents["private"] for row in rows):
                    raise AssertionError("A result contained the other account's source")
                result = {"mode": mode, "case": case["key"], "language": case["language"], "search_ms": round(search_ms, 1)}
                if case["document"] is not None:
                    rank = match_rank(rows, documents[case["document"]], case)
                    result["rank"] = rank
                    first += rank == 1
                    found += rank is not None
                    total += 1
                else:
                    result["unsupported_candidate_count"] = len(rows)
                print(json.dumps(result))
            print(f"{mode} with exact page and excerpt: recall@1 {first}/{total}, recall@10 {found}/{total}")

        # Prove both page locations independently of errors in the full OCR excerpt.
        if not match_rank(search(token, chapter, "exercice 12"), documents["energy"], {"page": 2, "excerpt": "Exercice 12"}):
            raise AssertionError("The text PDF did not return the exercise on page 2")
        if not match_rank(search(token, chapter, "Celsius"), documents["water"], {"page": 1, "excerpt": "Celsius"}):
            raise AssertionError("The JPEG did not return the OCR keyword on page 1")
        print("PDF page 2, JPEG page 1, and cross-account checks passed")
    finally:
        failures = cleanup(admin, public_key, uploads, created_accounts)
        if failures:
            note = "Fixture cleanup encountered errors: " + "; ".join(failures)
            original_error = sys.exception()
            if original_error is None:
                raise RuntimeError(note)
            original_error.add_note(note)


if __name__ == "__main__":
    main()
