# GetStudy RAG architecture and workflow

> **Current Status Note (14 December 2026):** This document captures the December 11, 2026 pre-rebuild RAG snapshot. For the current **V3.1.1 selective AI backend rebuild** (`course_ai` durable runs, retention/export/journal safeguards, L2 Karpathy E5–E8 real-PDF/OCR + compound `TD`/`TP` retrieval & `B4` hybrid abstention gate, L3 OpenRouter ZDR gateway + `/admin/ai` Studio + Section 9 analytics, and L4 preflight), see [AI-PROGRESS.md](AI-PROGRESS.md) and [AI-IMPLEMENTATION.md](AI-IMPLEMENTATION.md).

**Repository snapshot dated December 11, 2026.** GetStudy’s document assistant is French-first, with English support to be evaluated separately. Its job is to answer from a student’s selected file, a named document, or the current chapter, and cite the relevant page of the exact upload. The current checkout provides a local retrieval and generation pilot. Hosted generation and production capacity are unverified.

This handoff describes the behavior in the current source. The [target architecture](RAG-ARCHITECTURE.md), [research and alternatives](RAG-RESEARCH.md), and [implementation plan](../tasks/plan.md) give the design rationale, prior experiments, and remaining work.

## 1. Components and data ownership

| Component | Responsibility |
| --- | --- |
| Next.js Ask API | Validates the request and student session, resolves scope, retrieves evidence, selects text or vision, and assembles citations. |
| Supabase Auth and Postgres | Enforce document ownership. Postgres stores chapter links, page-numbered excerpts, optional vectors, upload-bound page geometry, and the per-account Ask counter. |
| Private Supabase Storage | Holds original uploads in `study-documents`. A document’s generated Storage path contains its owner and document IDs. Storage object ID and version bind an index to the correct upload. |
| Supabase Queues (`pgmq`) | Queues uploads for indexing and tracks attempts using a visibility lease. |
| Python index supervisor and offline parser | The supervisor claims jobs and downloads bytes. The parser extracts text, runs Tesseract when appropriate, and emits bounded page metadata and passages. |
| Optional E5 encoder | Uses the pinned `intfloat/multilingual-e5-small` revision for 384-dimensional normalized text vectors. An indexing worker embeds passages, and a separate warm service embeds questions. |
| Python crop supervisor and offline renderer | Verify the student’s access, source digest, and the requested page or region. Render a bounded PNG from the original bytes. |
| Private generation endpoint or OpenRouter | Generates a short answer from bounded evidence or abstains. GetStudy owns retrieval, document access, and citation resolution. |

[Ask endpoint](../src/app/api/assistant/ask/route.ts) · [Index supervisor](../scripts/index_pdf.py) · [Embedding service](../scripts/serve_embeddings.py) · [Page evidence migration](../supabase/migrations/20261205170000_document_page_evidence.sql) · [Model adapter](../src/lib/workspace/assistantModel.ts)

```mermaid
flowchart LR
    U[Student] --> S[Private Supabase Storage]
    S --> Q[Upload trigger and durable queue]
    Q --> W[Index supervisor]
    W --> P[Offline PDF and image parser]
    W --> EV[Optional passage embedding]
    P --> W
    EV --> W
    W --> D[(Postgres passages, vectors and page evidence)]
    U --> A[Next.js Ask]
    A --> D
    A --> E[Optional warm query encoder]
    A --> C[Private crop supervisor]
    S --> C
    C --> R[Offline PNG renderer]
    C --> A
    A --> M[Private model or OpenRouter]
    M --> A
    A --> O[Answer, excerpts or an explicit status]
```

## 2. Upload and indexing workflow

1. **Reserve and upload.** The app creates an owned document record and the student uploads the file to private Storage. A Storage trigger queues a PDF, PNG, or JPEG when an eligible object is created or changed. Documents can be linked to chapters. Other library formats, such as Word or TeX, have no RAG indexing path in the current worker.
2. **Claim and check freshness.** The worker claims one job with a 180-second visibility lease. It compares the current object ID and version with the job, downloads bounded bytes, and renews the lease around extraction and during embedding batches. Publication and completion require the current attempt. A worker that loses its lease discards its result.
3. **Extract text and images.** PDFium reads native PDF text. Tesseract can run on a page with no alphanumeric text and visible objects, or one with short native text and a dominant image. The worker selects OCR text only when it has more alphanumeric characters. PNG and JPEG inputs are treated as one page, with EXIF orientation applied before OCR. The worker image provides French, English, and Arabic OCR data. French handwriting and mathematical notation still need dedicated accuracy evaluation.
4. **Chunk and optionally embed.** Extraction keeps physical PDF page numbers and splits text into page-bounded passages of up to 1,200 characters, preferring a nearby whitespace break. Each passage keeps an ordinal and its extraction method. When semantic indexing is enabled, the worker generates passage vectors in batches of 16 using the `passage: ` prefix. Keyword-only indexing is a separate worker mode. A configured embedding failure follows the job failure and retry rules.
5. **Publish.** The default queue worker sends the passages, optional vectors, page manifest, and source SHA-256 to a leased RPC. Postgres checks the current Storage object and commits publication and job completion together. Reprocessing unchanged passages with a keyword-only worker can preserve existing vectors for the same source. A file replacement or deletion hides the previous version’s evidence from search and crop authorization.

The parser runs in a network-disabled, read-only, non-root container for hosted-worker use. The trusted supervisor holds Storage credentials and passes only source bytes and extraction arguments to the parser. Ingestion bounds include 50 MiB per input, 500 PDF pages, 1,000 passages per upload, 20 megapixels for standalone images, and a 120-second parser deadline. A disposable local stack also supports subprocess diagnostics. [Queue migration](../supabase/migrations/20261202170755_pdf_index_queue.sql) · [Supported input types](../supabase/migrations/20261202175349_document_ocr.sql) · [Extractor](../scripts/extract_document.py) · [Sandbox](../scripts/parser_sandbox.py) · [Embedding preservation](../supabase/migrations/20261202224242_preserve_document_embeddings_on_retry.sql)

### Indexing fallbacks

| Condition | Current behavior |
| --- | --- |
| Native PDF text is sparse and the page looks scanned | Try OCR. Keep native text if OCR produces no improvement by the current character-count heuristic. |
| Optional figure layout extraction fails | Publish the page geometry and searchable text with an empty region list. |
| A page is blank | Preserve its physical page number and geometry if the document as a whole yields searchable passages. |
| The upload is unreadable, exceeds content limits, or yields no searchable text | Stop indexing that source and surface a terminal failure for the current upload. Ask requires a searchable passage on the target page to reach its visual route. |
| Temporary worker, network, or database error | Leave the job eligible to retry when its lease expires, up to three attempts. Terminal failures are archived. |
| Source was removed or replaced, or another worker owns the lease | Publish nothing from that attempt. A replacement upload has its own current-version work. |

[Worker outcomes](../scripts/index_pdf.py) · [Index status migration](../supabase/migrations/20261204114014_assistant_index_status.sql)

## 3. Question intake, scope, and ranking

The UI sends `POST /api/assistant/ask` with its signed-in same-origin session cookie. The endpoint accepts JSON up to 4 KiB, trims and bounds the question to 300 characters, and checks the account-wide database limit of 30 Ask requests per minute. The client can send a `documentId`, `documentName`, or `chapterId`. The `generate` field is optional. A request with `generate: true` can invoke a model when generation is also enabled on the server and an eligible runtime is configured.

```json
{
  "question": "Que représentent les axes du graphique 2 à la page 86 ?",
  "documentName": "Circuits_logiques.pdf",
  "generate": true
}
```

1. **Resolve scope under the student’s identity.** A selected document ID wins. Otherwise, Ask looks up an explicit title or filename, or one quoted in the question. Matching handles case and accent equivalence. Chapter-linked matches take precedence when disambiguating a name, and an owned file outside the chapter can still resolve. With multiple eligible files, Ask returns choices. With no file reference, it uses the authorized chapter.
2. **Build search terms.** General questions use bounded keyword terms and can also use a query vector with the `query: ` prefix. For exact exercise references, the query matches the phrase and its number, then filters for the exact label in the returned passage. That keeps `Exercice 12`, `12a`, and `12.1` distinct.
3. **Rank authorized evidence.** Postgres combines lexical candidates from full-text search with exact cosine-distance neighbors from pgvector when a query vector is available. Each hybrid branch contributes up to 20 candidates, fused by reciprocal rank with a constant of 60. General Ask retrieval requests up to 10 results. The encoder has a 500 ms query deadline. An unavailable or invalid embedding leaves keyword search available. SQL query failures remain backend errors.
4. **Return candidates or proceed.** With generation off, Ask can return the ranked excerpts directly. With generation on, it rechecks current passage access and considers up to six excerpts for answer generation. References carry one-based pages, passage ordinals, and whether the text was embedded or OCR-derived.

[Request contract](../README.md) · [Scope and retrieval](../src/lib/workspace/assistant.ts) · [Query embedding](../src/lib/workspace/assistantEmbeddings.ts) · [Document hybrid SQL](../supabase/migrations/20261204010606_assistant_document_hybrid.sql) · [Chapter hybrid SQL](../supabase/migrations/20261202171525_pdf_semantic_search.sql)

## 4. Visual evidence and crop authorization

The page manifest includes physical page number, displayed dimensions, rotation, and ordered regions. Rectangles are normalized to the displayed page with a top-left origin. The current detector finds substantial top-level embedded PDF images. It skips content-clipped objects and scan-like image layouts where the boxes could be misleading. A clear numbered caption directly beneath an image can classify it as a figure, graph, table, or equation. Ambiguous labels stay generic. Vector-only drawings, figures inside scans, and full semantic layout analysis are outstanding.

| Question or evidence | Route |
| --- | --- |
| Ordinary definition or question with readable text | Send the chosen excerpts to the text pool. |
| Numbered graphic on an identified page and one reliable matching region | Send that crop to the vision pool. A numbered reference without an explicit page needs a matching label in retrieved text to identify the page. |
| Question about axes, units, legends, or multiple panels | Use a whole page when the available passages identify one authorized page. |
| Page is identified and no matching region is available | A bounded whole page is the visual fallback. |
| More than one page remains plausible, or several regions match a tight crop | Skip the visual request and return available authorized excerpts. |
| OCR-backed image upload is retrieved | Use its single page as visual evidence. |

Ask signs a short-lived, single-use grant containing the student’s session, document and page, optional region, and exact Storage identity, digest and bounds. The crop supervisor checks the signature, expiry, nonce and current source. It fetches the bytes through the student’s Storage access, verifies SHA-256, and passes bytes plus bounded coordinates to the offline renderer. It checks the source again after rendering. Ask checks the returned source descriptor before model dispatch. Temporary crop failure leaves the current text excerpts available.

The PNG limit is 1,600 pixels on the longest edge and 512 KiB for the encoded image input, including its data URL prefix. A crop can be geometrically correct while missing context. On page 86 of the circuits PDF, the detected crop showed two timing traces, while the whole page also showed `CLK`, `D`, `Q`, and the third trace. This motivates the whole-page route for questions about labels or surrounding context. [Evidence planner](../src/lib/workspace/assistantRouting.ts) · [Crop authorization SQL](../supabase/migrations/20261206143000_document_crop_source.sql) · [Crop server](../scripts/serve_document_crops.py) · [Crop supervisor](../scripts/document_crop.py)

## 5. OpenRouter model selection and fallbacks

| Input | Default primary | Default backup |
| --- | --- | --- |
| Text excerpts | `baidu/ernie-5.5-flash-preview:free` | `nvidia/nemotron-3-ultra-550b-a55b:free` |
| One PNG crop or whole page | `nvidia/nemotron-3.5-super-vl:free` | No second vision model in the supplied set. The pool can accept an approved image-capable free backup. |

- **One primary and at most one backup per Ask.** A good primary answer ends the sequence. A clean abstention, unusable output, or eligible provider availability error can trigger a backup from the same input type. Before the second attempt, Ask must reauthorize the same evidence within the same deadline. The first answer that clears validation is used.
- **Quota and deadline behavior.** HTTP 429, an embedded 429, `Retry-After`, or a timeout stops further attempts for that Ask. HTTP 404, 502, and 503 can allow fallback when `Retry-After` is absent. An unavailable runtime, busy model slot, or unusable response can leave Ask with excerpts. If a valid abstention was received and the backup produces no answer, the abstention is kept.
- **Bounded payload.** The model receives the question and up to six excerpts of 720 characters or a single PNG. Evidence IDs are local to the request. The adapter caps generation at 256 tokens and the response body at 16 KiB. Generation work has a 6.2-second window from request start inside the 8-second Ask budget, with a 3.6-second crop request cap and up to 5.5 seconds for OpenRouter attempts inside that window. The per-process model slot and per-account Ask counter provide local and request-level bounds. The shared daily model-attempt ledger and request deduplication are outstanding.
- **Server-side configuration.** Set `GETSTUDY_ASSISTANT_GENERATION_ENABLED=1` and `GETSTUDY_ASSISTANT_PROVIDER=openrouter` to select this adapter. `OPENROUTER_API_KEY` stays server-side. The optional `GETSTUDY_OPENROUTER_TEXT_MODELS` and `GETSTUDY_OPENROUTER_VISION_MODELS` each accept up to two explicit `:free` IDs. The fixed OpenRouter HTTPS endpoint uses data-collection and zero-data-retention routing filters by default and disables automatic provider fallback. The private OpenAI-compatible adapter remains available. [Model adapter](../src/lib/workspace/assistantModel.ts) · [Configuration and local commands](../README.md)

## 6. Citation verification and result scenarios

```mermaid
flowchart TD
    A[Validate the question, session and Ask quota] --> B[Resolve the owned document or chapter]
    B -->|Scope missing, unavailable or ambiguous| S[Return a scope status]
    B --> C[Retrieve passages using keywords or hybrid search]
    C -->|No current candidate| N[Return index status or no evidence]
    C -->|Candidate passages| D{Generation enabled and opted in}
    D -->|No| E[Return excerpts]
    D -->|Yes| P{Resolve evidence type}
    P -->|Text| M[Request a model response]
    P -->|Visual page identified| R[Authorize and render crop or page]
    P -->|Location unclear| E
    R -->|Image ready| M
    R -->|Unavailable or outside limits| E
    M -->|Primary result eligible for retry| Q{Backup, time and fresh access available}
    Q -->|Yes| F[Request one same-modality backup]
    Q -->|No| V[Validate answer and recheck source]
    M -->|Other primary outcome| V
    F --> V
    V -->|Current valid answer| O[Return versioned citations and answer]
    V -->|Cannot answer| H[Return current evidence, abstention or no evidence]
```

The model returns a structured answer with evidence IDs or an explicit abstention. For text, each quote must match a continuous span of an excerpt sent to the model, allowing limited normalization. For vision, GetStudy resolves the single evidence ID to the authorized document, physical page, and optional region ordinal. Successful answer citations carry `storageObjectId` and `storageVersion`. Source freshness and access are checked before returning the answer. If a source changes during a call, GetStudy discards the affected answer. Material already sent to a provider stays subject to that provider’s retention policy.

| Scenario | Ask result |
| --- | --- |
| Missing document and chapter context | `needs_scope` |
| Requested scope is missing or inaccessible | `not_found` |
| More than one eligible file matches the title | `choose_document` with choices |
| The selected upload has a pending or retryable indexing job | `indexing` |
| The selected upload reached a terminal indexing failure | `index_failed` |
| The selected upload has no searchable passages or tracked job | `not_indexed` |
| The current index has no matching passage | `no_evidence` |
| Retrieval-only request or usable excerpts after generation fails | `evidence` with citations |
| Model says the supplied evidence is insufficient and a backup cannot answer | `insufficient_evidence` with current excerpts |
| Model supplies a usable answer and sources remain current | `answer` with versioned citations |
| Upload replaced or deleted during generation | Discard the generated answer. Return still-current excerpts or `no_evidence`. |
| Malformed request, oversized body, or wrong content type | HTTP `400`, `413`, or `415`, respectively |
| Unauthenticated or anonymous session | HTTP `401` |
| Account Ask limit reached | HTTP `429` with `Retry-After` |
| Required backend call fails or the request deadline expires | HTTP `503` or `504`. A model-specific timeout can still return excerpts when required rechecks succeed. |

The checks establish source and citation validity. A legitimate citation can still accompany a misread axis, wrong sign, or unsupported claim. Automatic symbolic or unit verification, independent formula transcription, and external reference checking remain outside the current path. The model’s role is read-only answer generation. [Answer orchestration](../src/lib/workspace/assistantGeneration.ts) · [Answer validation](../src/lib/workspace/assistantModel.ts) · [HTTP route](../src/app/api/assistant/ask/route.ts)

## 7. Verification and release status

| Evidence | What it established |
| --- | --- |
| Local production-build Ask smoke with real Supabase, isolated crop worker, and fake generation | Exercised retrieval compatibility, text, crop and whole-page routes, versioned citations, account isolation, invalid model citations, model timeout, and deletion during generation. |
| Circuits PDF retrieval sample | A supporting page appeared in the top ten for eight of eight labeled questions. The layout pass found 15 embedded-image candidates across 14 of 122 pages. Those counts do not measure detector recall or general answer accuracy. |
| Small French held-out retrieval baseline | The exact page and excerpt ranked first for two of three answerable keyword queries and three of three hybrid queries. |
| Local OpenRouter adapter probe | Four live calls used synthetic evidence. The final Super VL call identified volts on a French graph in 1.76 seconds using explicit **local standard routing**. The restricted ERNIE and Super VL calls returned `404`. This establishes a working local vision path under the test setting, with hosted policy compatibility and broader accuracy still open. |
| Local automated checks and repository CI | The model-pool implementation passed 33 Node tests and a production build. Earlier crop verification recorded 31 Python tests and 259 local database assertions. The repository CI definition includes the database, parser, grant, model, routing and Ask checks. These are historical local results and configured CI coverage. |

[Evaluation notes](RAG-RESEARCH.md) · [Implementation checkpoints](../tasks/plan.md) · [CI workflow](../.github/workflows/ci.yml)

## 8. Remaining rollout work

The current performance design uses a background queue, bounded parallelism in the embedding service, a warm encoder, indexed Postgres full-text search, bounded candidate lists, and exact vector search inside the authorized scope. Passage vectors and page manifests are persisted. Ask responses use `private, no-store`, and the crop is rendered on demand. A shared answer or crop cache and an approximate vector index remain evaluation candidates if measurements justify them. [Embedding service](../scripts/serve_embeddings.py) · [Retrieval design and benchmarks](RAG-RESEARCH.md)

1. **Provider and budget.** Confirm approved endpoints for student data and verify hosted data-retention policy. Add shared daily per-user and provider-pool attempt budgets, request deduplication, and independently expiring concurrency leases. The standard-routing override is for synthetic or approved samples on loopback Supabase.
2. **Visual coverage and French accuracy.** Build labeled evaluations for vector diagrams, dense tables, scanned pages, handwritten symbols, and ambiguous sources. Compare retrieval recall separately from passage fidelity, claim accuracy, and abstention. Benchmark an additional layout parser or visual retrieval lane where the existing index fails to find the page. Add supported formula and unit checks when the inputs can be verified.
3. **Hosted integration and performance.** Apply RAG migrations before enabling matching workers. Verify isolated parsing and crop rendering on the intended worker host and use a private HTTPS path for remote crop requests. Instrument queue age and retrieval, crop and generation latency. Measure from Tunisia or a representative client at 1, 4, and 8 concurrent requests while indexing runs. Current tests provide no production user-capacity estimate.
4. **UI and release.** Wire result statuses and version-safe citation opening into the UI. Verify page and highlight behavior, limits and rollback in an authenticated pilot. Expand access only after the labeled quality and isolation checks pass.

The release targets in the plan include at least 90% Recall@10 for answerable questions, at least 95% correct cited page locations, zero cross-account or stale-source results in the test suite, and p95 authorized retrieval at or below 600 ms. They are targets for evaluation. [Release plan and acceptance criteria](../tasks/plan.md)
