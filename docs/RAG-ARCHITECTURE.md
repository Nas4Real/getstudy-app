# GetStudy document assistant architecture

> **Current Status Note (14 December 2026):** This target RAG architecture note predates the V3.1.1 launch-contract & AI Studio rebuild. See [AI-PROGRESS.md](AI-PROGRESS.md) and [AI-IMPLEMENTATION.md](AI-IMPLEMENTATION.md) for the implemented `course_ai` architecture, security/budget invariants, L2 E5–E8 retrieval experiments, and local verification status (`$0` spend, `external_inference_disabled = true`).

This is the target design for the French-first document assistant. It covers private course uploads, search within the student's library or open chapter, and answers with page citations. It preserves the existing Next.js and Supabase stack. The implementation sequence is in the [project plan](../tasks/plan.md).

## Decisions

| Responsibility | Design |
| --- | --- |
| Request boundary | Next.js authenticates the student, resolves the document or chapter, enforces limits, and assembles the answer and citations. |
| Source and search | Private Supabase Storage holds originals. Postgres holds versioned page metadata, passages, and 384-dimensional E5 vectors. Supabase Queues carries ingestion work. |
| Ingestion | A private supervisor claims jobs, obtains the exact upload version, invokes an isolated parser, embeds searchable passages, and publishes through a lease-checked transaction. |
| Query compute | A warm private E5 encoder handles query embeddings. A trusted crop supervisor fetches the authorized source and invokes an offline renderer with independent capacity from ingestion. |
| Answer generation | A server-side adapter accepts bounded evidence and returns a structured answer or abstention. It can target a private model and, when enabled for the data policy, an approved external endpoint. |

```mermaid
flowchart LR
    U[Student] --> A[Next.js Ask API]
    U --> S[Private Supabase Storage]
    S --> Q[Supabase index queue]
    Q --> W[Index supervisor]
    W --> P[Isolated PDF and image parser]
    W --> E[Private E5 encoder]
    W --> D[Postgres page metadata, text, and vectors]
    A --> E
    A --> D
    A --> C[Trusted crop supervisor]
    S --> C
    C --> V[Offline page renderer]
    C --> A
    A --> M[Model adapter]
    A --> R[Answer and verified page citations]
```

The existing keyword and hybrid retrieval paths, leased queue, and indexing statuses provide the starting point. The local real-document benchmark found a relevant page in the top ten for all eight labeled questions in the circuits PDF. The separate 22-PDF archive exposed handwritten OCR errors. On one scanned thermodynamics exercise, the vision model read the page crop correctly after abstaining on the garbled OCR. This establishes feasibility for that example. Hosted availability, handwritten extraction quality, and target throughput still require measurement. [Retrieval research](RAG-RESEARCH.md)

## Upload, extraction, and publication

1. **Finalize the upload.** Keep the existing Storage event as the indexing trigger. Identify work by document ID, Storage object ID and version, and pipeline revision. Deduplicate repeated triggers. Persist a stable job identity before processing.
2. **Claim and preflight.** The supervisor checks the current owner and upload version at claim time. It fetches bounded source bytes and records their SHA-256 digest after confirming the source is still current. The isolated parser gets the bytes and extraction options and checks the media signature. Its runtime has a non-root identity, no network, no credentials or access to the supervisor's environment, a read-only filesystem, bounded scratch space, and CPU, memory, process, and time limits. Enforce the limits outside the parser process and kill its process group on timeout.
3. **Extract page evidence.** Preserve reading order, line breaks, block boundaries, and page dimensions where available. Process scans and suspicious embedded text with OCR. Repeated watermarks and garbled character sequences can make a page appear to contain usable text. Record extraction method and specific reliability signals per page or region so routing can use them. Keep the original page as the source for visual verification.
4. **Chunk and embed.** Start with the existing page-bounded chunks of up to roughly 1,200 characters. Keep a formula or table row together when its structure is available. Batch E5 passage embedding and pin the model revision, dimensions, and input preprocessing. Allow keyword publication when embeddings are unavailable. Give the vector-only retry its own job identity keyed to the published generation and encoder revision. That retry can publish vectors only while its generation and text digest still match the current publication.
5. **Publish atomically.** Stage a generation privately. Publish it and complete its job in one Postgres transaction after comparing the current source version and active lease identity (job ID and attempt in the existing queue). Passages, page metadata, and index status change together. A reindex of the same upload can continue serving its prior published generation until the replacement is ready. A replaced or deleted upload makes its old generation ineligible for search immediately. Unpublished staging and retired generations have bounded retention.

Keep one job per document for the first pilot. Add checkpointed page batches within that job if long scans regularly hit the current extraction deadline. A checkpoint belongs to one upload version and pipeline revision, with writes protected by the claimed lease. Bound attempts and total age. Use one documented requeue path for exhausted transient failures.

| Condition | Worker behavior |
| --- | --- |
| Duplicate trigger or job replay | Reuse the existing generation identity. Confirm the final publication on retry. |
| Lease lost, source replaced, or source deleted | Stop local work and discard stale staging. The publication check rejects late results. |
| Temporary Storage, encoder, or database failure | Retry with backoff and jitter, within the job's retry budget. Keep indexing status visible. |
| Unsupported format, unreadable file, or resource limit | Record a bounded terminal status with an actionable reason such as encrypted file or page limit. |
| Readable text with unreliable handwriting or notation | Publish searchable passages and record the affected regions for possible vision routing. |

The queue handler should renew its lease while processing and stop on lost ownership. Start with bounded worker slots and per-owner outstanding-job limits. Use separate limits for ingestion, query embeddings, and interactive crops so an upload burst cannot occupy all query capacity.

## Page geometry, equations, tables, and figures

Each published passage keeps its source document, generation, one-based PDF page, passage ordinal, excerpt, and extraction method. Add an ordered set of typed page regions with stable IDs within the generation, section paths, and recognized labels. A region can represent prose, a heading, a theorem, an exercise, an equation, a table, or a figure. Keep the observed text and any derived transcription in separate fields with their extraction method and revision. Attach section titles and labels to the searchable representation while quote validation uses the observed text. Add page dimensions and rotation and optional source rectangles for regions with reliable geometry. Define rectangles as normalized coordinates relative to the displayed, rotated page, with a top-left origin. Use one transform for both viewer highlights and crop requests. If the evidence has page-only precision, return a page citation.

| Evidence | Search representation | Answer evidence |
| --- | --- | --- |
| Prose | Text, headings, and surrounding paragraph | Exact excerpt with the original page |
| Equations | Nearby definitions, symbols the extractor preserved, and equation labels | Reliable text or a crop of the intact formula. The generator can return LaTeX after reading it. Render supported LaTeX through the app's restricted renderer. |
| Tables | Title, headers, and row labels when extraction preserves their relationships | Relevant rows with their headers and units, as structured text or a single crop |
| Figures | Caption, nearby paragraph, and labels that can be read | A crop that preserves the relevant labels, axes, units, and legend |

Retain math-significant Unicode and layout information. A missing negation bar, minus sign, subscript, or table header makes the affected claim uncertain even when the passage ranks well. Treat generated LaTeX as answer content. Render it without trusted commands or raw HTML, and attach the original source citation so the student can verify the notation.

Begin with local extraction and a page-level reliability check. Benchmark a layout-aware parser adapter such as Docling on pages with reading-order, formula, table, or figure failures. Track headings and captions independently from verbatim body text. A table row carries the identity of its parent table so the evidence builder can include the header and units within the answer budget.

## Search, routing, and citations

1. **Resolve scope once.** Authorize the selected file, quoted title, or open chapter using the signed-in student's session. Document and chapter searches restrict candidates to current published generations the student can access. Ambiguous names return choices. Keep the exact exercise-label path and favor the existing hybrid search for general questions.
2. **Find evidence.** Run the existing Postgres full-text and exact pgvector cosine searches and fuse their rankings. Keep keyword retrieval available when the encoder is unavailable. Use title, page number, headings, and reliable caption matches as additional anchors as needed. A retrieved page is a candidate. Whether its text supports the requested claim determines the route.
3. **Choose one route.** Send readable text for ordinary questions. Route directly to vision when the question requires a known formula, row, diagram, or handwritten value and local evidence flags indicate the relevant region is unreliable. When coordinates are unavailable, use one bounded page image only if the page is confidently identified and image processing is allowed. If the page cannot be located with reasonable confidence, return available excerpts or ask the student to choose a page. The OpenRouter pilot allows one primary request and at most one fallback from the same modality. Recheck the source before a second request and preserve the original deadline.
4. **Check freshness and render safely.** Resolve every reference from the authorized candidate set. Recheck the current source just before issuing a crop or sending evidence and again before returning citations. A later deletion prevents future delivery, while data sent during an already authorized in-flight provider request remains subject to that provider's retention policy. Attach document ID, page, optional region, and source version from GetStudy. Verify text quotes against the exact passage sent, and treat the vision transcription as model output next to its source crop. If the runtime times out or the answer has invalid citations, return available excerpts or an abstention.

The Ask service issues the crop supervisor a short-lived grant scoped to the owner, document, Storage object ID and version, page, and allowed rectangle. The supervisor checks the grant, fetches the source itself, and verifies its digest against the published generation before the renderer receives the bytes. The renderer receives bytes and bounded page coordinates only. It follows the same isolation policy as extraction. The supervisor returns bounded image bytes to Ask. Document content and model output are untrusted data. Generation has no tools to mutate the student's workspace. The adapter owns transport, provider parameters, bounded responses, and cancellation. Keep the UI-facing statuses compatible with existing retrieval callers and add answer fields through an explicit opt-in contract verified with fixtures.

### Retrieval escalation and formula checks

The query planner first resolves exact labels and an eligible scope. For broader questions, it uses keyword and semantic fusion. Keep the retrieved passage as the citation anchor. Where needed, expand it to the owning theorem, table header, caption, or nearby region within the same published generation. Apply a local cross-encoder only if a benchmark shows that it improves a bounded shortlist within the latency target. An optional visual retrieval lane can contribute its own page candidates when degraded OCR keeps a page out of text search. Restrict its candidate scoring to the authorized owner, resolved document or chapter, and eligible published generations. Resolve the returned IDs against the current Postgres publication before they become evidence.

Verify claims in three steps. Resolve the cited region or page. Check that the assigned excerpt or visual transcription supports the claim. Recompute simple arithmetic and check units or symbolic equivalence where the parts, definitions, and assumptions are available. Use a bounded expression grammar for supported operations and keep free-form document and model strings outside the evaluator. A successful calculation establishes consistency with its inputs. When meaning depends on a critical symbol or value, require independent evidence of the reading, such as reliable native text or an independently extracted formula that agrees with the crop transcription. Without agreement, show the source and mark the formula unverified or abstain. Show an explicitly requested reference check as distinct evidence with its own source and conventions. The offline [research and benchmark plan](RAG-RESEARCH.md#architecture-research-update-for-french-scans-equations-and-figures) describes the candidate adapters and comparison criteria.

## Privacy, capacity, and spend

- Keep provider selection server-side and scoped to the environment, tenant data policy, and modality. Use the private runtime or a provider approved for the chosen data. The NVIDIA OpenRouter free route accepted the supplied test crop with default routing but rejected the restricted text test. Keep it a controlled testing option while provider retention and tenant terms are unresolved. Avoid automatic failover to a paid endpoint or a provider with different data handling.
- Require a request ID on the opt-in generation path. Bind it to the account and a fingerprint of the normalized question and resolved scope. Reserve the daily per-user and provider-pool budgets atomically. A duplicate in flight gets a pending result or excerpts, and a reused ID with different input is rejected. Mark the attempt spent before dispatch and treat any ambiguous outcome as spent. Expire concurrency leases independently from the daily attempt counter. At the cap, on a duplicate with an expired result, or on provider rate limiting, return excerpts. Keep retrieval rate limiting independent of model spending.
- Start with at most six text passages of 720 characters each, or one bounded image with a maximum edge of 1,600 pixels and maximum encoded input size of 512 KiB. Cap generation at 384 output tokens in the pilot and enforce a deadline. Tune these defaults against labeled evidence and observed latency.
- Keep private answer responses uncached. Reuse extraction and embedding results only for the matching owner, source version, and pipeline revision. Reuse a crop only for the same owner, source version, page, rectangle, and rendering revision. Authorize access again before reuse and expire derived files. Keep model weights warm. Add more caches when measurements show a repeated bottleneck.
- Record timings for queue age, upload-to-index, extraction, encoding, database retrieval, crop render, model wait, and time to validated response. Record aggregate counts for fallback reason, OCR failure, invalid citations, HTTP 429, spend, and worker saturation. Keep document text, images, prompts, source paths, and credentials out of operational logs.
- Scale ingestion when queue age grows under the measured upload mix. Scale crop slots and model capacity when interactive queueing accounts for the latency gap. If exact scoped vector search misses its target on representative chapter sizes, inspect the query plan and test an approximate index against exact search for both latency and authorized-scope recall.

## Evidence required before rollout

Use the existing French-first fixtures and a separately held-out subset covering native text, scanned print, handwriting, formulas, tables, and figures. Include a small English control, ambiguous duplicate titles, questions absent from the source, and file content that attempts to give the model instructions. Keep student-supplied PDFs, ground truth, and benchmark outputs in the private evaluation workspace.

| Check | Pilot acceptance |
| --- | --- |
| Isolation and stale sources | Zero cross-account results, stale-version citations, or unauthorized crop fetches in automated concurrency and deletion tests. Prove the parser has no network access or inherited credentials. |
| Retrieval quality | At least 90% recall within the top ten for labeled answerable cases. Report each document category and language separately. |
| Citation and answer quality | At least 95% correct supporting page locations for emitted answers. Independently review whether the cited evidence supports the answer. Record correct abstentions and false abstentions. |
| Visual fidelity | Every answer in the labeled high-risk formula and table set either preserves the required symbols, row and column relationships, and units or abstains. Set and record a minimum answer-coverage floor on answerable visual questions after baseline measurement and before student rollout. |
| Latency and load | Measure p50 and p95 with 1, 4, and 8 concurrent questions while indexing runs. Check the 600 ms p95 retrieval target and measure time to validated JSON separately for text and image. Apply the five-second p95 first-visible-token target at four concurrent chats when streaming is implemented. Set upload-to-index budgets after measuring the pilot host. |
| Limits and failure recovery | Verify the one-request cap, endpoint policy, and safe fallback under rate limiting, model timeout, lease loss, and interrupted indexing. Verify a rollout switch can pause generation and queue consumption independently. |

Implement in this order. Isolate the parser and exercise upload lifecycle failures first. Add versioned page evidence and on-demand crop rendering next. Then wire and evaluate budgeted text and vision routing and the citation contract. Run hosted load and quality checks before opening the feature to students.
