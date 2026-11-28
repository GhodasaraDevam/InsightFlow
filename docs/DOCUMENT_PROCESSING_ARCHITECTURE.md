# InsightFlow — Document Processing Pipeline Architecture

## 1. Overview

Milestone 4 introduces the background processing pipeline for InsightFlow. Phase 4.1 establishes the foundational asynchronous queue engine and worker process. Rather than introducing third-party queue dependencies (such as Redis and BullMQ), InsightFlow leverages its existing MongoDB Atlas deployment to provide a persistent, fault-tolerant, and atomic FIFO background job queue.

```mermaid
flowchart TD
    subgraph APILayer["API Process (Express)"]
        Client[Client Upload Request] -->|POST /api/v1/documents/upload| UploadHandler[Document Controller]
        UploadHandler -->|Persist Document metadata| DocCollection[(MongoDB: documents)]
        UploadHandler -->|enqueueJob with activeKey| JobQueueService[Job Queue Service]
        JobQueueService -->|Insert queued job| JobCollection[(MongoDB: processing_jobs)]
    end

    subgraph WorkerProcess["Worker Process (DocumentWorker)"]
        WorkerDaemon[DocumentWorker Daemon] -->|Poll at WORKER_POLL_INTERVAL_MS| JobQueueService
        JobQueueService -->|Atomic findOneAndUpdate lease| JobCollection
        WorkerDaemon -->|Claimed Job + unique leaseToken| ActiveJobRunner[Job Execution Runner]

        subgraph LeaseMaintenance["Lease Maintenance & Execution"]
            ActiveJobRunner -->|Periodic Heartbeat at WORKER_HEARTBEAT_INTERVAL_MS| HeartbeatLoop[renewLease]
            HeartbeatLoop -->|Update leaseExpiresAt while status: processing| JobCollection
            ActiveJobRunner -->|Run Pipeline Handler| HandlerFn[documentExtractionJobHandler]
            HandlerFn -->|Phase 4.2: Extraction Pipeline| HandlerResult[Handler Resolution]
        end

        subgraph IntermediateTransitions["Phase 4.2 Intermediate Transitions"]
            HandlerResult -->|On Success with leaseToken| CompleteJob[completeJob]
            CompleteJob -->|status: completed, progress: 35, unset lease| JobCollection
            CompleteJob -->|processingStatus: chunking| DocCollection

            HandlerResult -->|On Failure with leaseToken| FailJob[failJob]
            FailJob -->|Permanent or attempts >= maxAttempts| TermFail[status: failed, unset lease]
            TermFail --> JobCollection
            TermFail -->|processingStatus: failed| DocCollection
            FailJob -->|Retryable: attempts < maxAttempts| RequeueJob[status: queued, nextRetryAt with backoff + jitter]
            RequeueJob --> JobCollection
        end

        subgraph StaleRecovery["Crash Recovery (Periodic Sweeper)"]
            Sweeper[releaseStaleJobs at WORKER_STALE_RECOVERY_INTERVAL_MS] -->|Query status: processing AND leaseExpiresAt <= now| JobCollection
            Sweeper -->|If attempts < maxAttempts| RequeueStale[Requeue with backoff]
            Sweeper -->|If attempts >= maxAttempts| TerminateStale[Mark FAILED]
            RequeueStale --> JobCollection
            TerminateStale --> JobCollection
            TerminateStale --> DocCollection
        end
    end
```

---

## 2. Queue Architecture & Data Model

The job queue operates over the `processing_jobs` collection via the `JobQueueService`.

### 2.1 Model Extensions (`ProcessingJob`)
The `ProcessingJob` schema was extended to support atomic leasing and deduplication:

| Field | Type | Description |
| :--- | :--- | :--- |
| `status` | `enum` | `'queued'`, `'processing'`, `'completed'`, `'failed'` |
| `jobType` | `enum` | `'text_extraction'`, `'chunking'`, `'embedding'`, `'full_processing'` |
| `attempts` | `number` | Counter incremented exactly once per successful lease claim. |
| `maxAttempts` | `number` | Upper retry threshold (default: 3). |
| `lockedBy` | `string` | Unique identifier of the worker claiming the job (e.g. `worker-1234-abcd`). |
| `leaseToken` | `string` | Cryptographically random UUID generated per lease claim. |
| `lockedAt` | `Date` | Timestamp of most recent lease claim or heartbeat renewal. |
| `leaseExpiresAt` | `Date` | Expiration deadline for the active lease. |
| `nextRetryAt` | `Date` | Future timestamp before which a queued job cannot be reclaimed. |
| `activeKey` | `string` | Unique compound active-state key: `${documentId}:${jobType}`. |

### 2.2 Uniqueness & Duplicate Job Prevention
To prevent race conditions and duplicate concurrent jobs for the same document and job type:
- An active job holds an `activeKey` string (`${documentId}:${jobType}`).
- A MongoDB partial unique index enforces uniqueness:
  ```ts
  processingJobSchema.index(
    { activeKey: 1 },
    {
      unique: true,
      partialFilterExpression: { activeKey: { $type: "string" } },
    }
  );
  ```
- When a job transitions to `'completed'` or `'failed'`, `$unset: { activeKey: 1 }` clears the field.
- If an upload or client request attempts to enqueue an active job while one is already active, `JobQueueService.enqueueJob` catches the MongoDB E11000 duplicate key error and returns `{ job: existingJob, isDuplicate: true }` without crashing or corrupting data.

---

## 3. Atomic Job Claiming & Leasing Lifecycle

### 3.1 Atomic FIFO Claiming
Jobs are claimed atomically using a single-document `findOneAndUpdate` operation:
```ts
const job = await ProcessingJob.findOneAndUpdate(
  {
    status: JobStatus.QUEUED,
    $or: [
      { nextRetryAt: { $exists: false } },
      { nextRetryAt: null },
      { nextRetryAt: { $lte: now } },
    ],
    $expr: { $lt: ["$attempts", "$maxAttempts"] },
  },
  {
    $set: {
      status: JobStatus.PROCESSING,
      lockedBy: workerId,
      leaseToken: crypto.randomUUID(),
      lockedAt: now,
      startedAt: now,
      leaseExpiresAt: new Date(now.getTime() + leaseTtlMs),
    },
    $inc: { attempts: 1 },
  },
  {
    sort: { createdAt: 1 },
    returnDocument: "after",
  }
);
```
- **FIFO Sorting**: `sort: { createdAt: 1 }` ensures older jobs are claimed first.
- **Atomic State Lock**: MongoDB document-level write locks prevent two concurrent workers from ever claiming the same job lease.
- **Single Increment**: `attempts` is incremented upon claim, never on failure.

### 3.2 Lease Tokens & Split-Brain Prevention
A worker identity alone (`lockedBy`) is vulnerable to split-brain execution if a worker temporarily stalls and then resumes after its lease expired. 

To guarantee safety:
1. Every successful claim generates a new `leaseToken` (UUID).
2. All subsequent operations (`renewLease`, `completeJob`, `failJob`) strictly require matching `_id`, `leaseToken`, and `status: 'processing'`.
3. If an expired lease was reclaimed or reset, a stale worker presenting an old `leaseToken` matches zero documents and cannot overwrite newer state.

### 3.3 Heartbeat Renewal
While processing, the worker periodically renews its lease every `WORKER_HEARTBEAT_INTERVAL_MS` (default: 10s):
- The renewal query requires `leaseExpiresAt: { $gt: now }`. An already-expired lease can never be revived by its previous owner.
- If renewal fails, the worker triggers an `AbortController.abort()` to halt execution immediately.

---

## 4. Retries, Failure Handling & Crash Recovery

### 4.1 Failure Handling
When a job fails during processing:
- **Permanent Errors** (e.g. `PermanentJobError` or unrecoverable schema validation): Immediately transitioned to `status: 'failed'` regardless of attempt count.
- **Retryable Errors** (e.g. network timeouts):
  - If `attempts < maxAttempts`: Requeued (`status: 'queued'`) with an exponential backoff with bounded additive jitter:
    $$\text{delayMs} = \min(\text{maxDelay}, \text{baseDelay} \times 2^{\text{attempts} - 1}) + \text{jitter}$$
    where $\text{jitter} = \text{random}(0, 0.25 \times \text{expDelay})$. The lease fields are cleared, but `activeKey` is retained.
  - If `attempts >= maxAttempts`: Marked `status: 'failed'`, `completedAt` is recorded, and `activeKey` is cleared.

### 4.2 Stale Lease Crash Recovery
If a worker process abruptly crashes or dies, its in-flight jobs remain in `status: 'processing'`. 

The `releaseStaleJobs` sweeper periodically checks for orphaned jobs where `status === 'processing'` and `leaseExpiresAt <= now`:
- Jobs with `attempts < maxAttempts` are reset to `status: 'queued'` with backoff.
- Jobs with `attempts >= maxAttempts` are marked `status: 'failed'`.
- Atomic `findOneAndUpdate` ensures multiple concurrent worker sweepers safely claim and recover stale jobs without race conditions.

---

## 5. Worker Process Lifecycle

The background worker is implemented as a standalone process in `src/workers/document-worker.ts`:
- **Independent Process**: Runs separately from the Express API (`npm run worker` or `npm run dev:worker`).
- **Configurable Concurrency**: Controls the number of simultaneous jobs processed via `WORKER_CONCURRENCY`.
- **Graceful Shutdown**: Intercepts `SIGTERM` and `SIGINT`, halts the polling loop, clears timers, waits for in-flight jobs to complete within a grace period, and cleanly closes the database connection.
- **Phase 4.2 Document Extraction Handler**: Replaced the Phase 4.1 temporary scaffold with `documentExtractionJobHandler`. Integrates with `documentExtractionService` to orchestrate secure Cloudinary download, SHA-256 integrity verification, PDF/DOCX text extraction, versioned persistence in `document_extractions`, and transitions `document.processingStatus` to `chunking` with intermediate job progress at 35%.

---

## 6. Document Extraction Architecture (Phase 4.2)

### 6.1 High-Level Extraction Workflow

```mermaid
flowchart TD
    JobClaimed[Worker Claims Job] --> StatusExtracting[Update document.processingStatus: extracting]
    StatusExtracting --> CloudinaryDownload[Cloudinary Authenticated Download]
    
    subgraph StorageSecurity["Storage & Integrity Validation"]
        CloudinaryDownload --> SignedURL[Generate 5-min Signed URL]
        SignedURL --> TLSCheck[Verify HTTPS & Cloudinary CDN Host]
        TLSCheck --> StreamDownload[Stream Buffer with Max Size Enforcement]
        StreamDownload --> ChecksumVerify[Cryptographic SHA-256 Checksum Match]
    end

    ChecksumVerify --> FormatResolution[Extractor Factory: MIME & Extension Match]

    subgraph Extractors["Format-Specific Extractors"]
        FormatResolution -->|application/pdf or .pdf| PDFEngine[PdfExtractor: unpdf]
        FormatResolution -->|application/vnd... or .docx| DOCXEngine[DocxExtractor: mammoth]
        PDFEngine --> PDFLimits[Page Limit & Text Size Checks]
        DOCXEngine --> DOCXLimits[Text Size & Archive Checks]
    end

    PDFLimits --> ExtractionOutput[RawExtractionOutput: rawText, pages, pageCount, wordCount]
    DOCXLimits --> ExtractionOutput

    subgraph Persistence["Persistence & Status Transition"]
        ExtractionOutput --> VersionCalc[Calculate extractionVersion]
        VersionCalc --> SaveExtraction[Persist to document_extractions collection]
        SaveExtraction --> UpdateDoc[Update Document: pageCount, wordCount, characterCount]
        UpdateDoc --> TransitionChunking[document.processingStatus = 'chunking']
        TransitionChunking --> CompleteJob[Complete Job: progress 35, metadata]
    end
```

### 6.2 Format-Specific Extractors & Cancellation Behavior

1. **PDF Extractor (`unpdf`)**:
   - Modern, ESM-native extraction engine built on `pdfjs-dist` without native canvas dependencies.
   - Preflight page count inspection: Loads document proxy via `getDocumentProxy()` and inspects `proxy.numPages` before parsing page text, immediately rejecting oversized PDFs without processing overhead.
   - Reuses the initialized proxy directly in `extractText(proxy, { mergePages: false })`.
   - Converts Node `Buffer` to `Uint8Array` as required by the underlying engine.
   - Preserves per-page structure (`ExtractedPage[]` with `pageNumber`, `text`, `characterCount`, `wordCount`).
   - Measures UTF-8 byte sizes using `Buffer.byteLength(text, "utf8")` during iteration and enforces the aggregate text size limit (`EXTRACTION_MAX_TEXT_SIZE_BYTES`, default: 10MB).
   - Extracts embedded PDF metadata (`title`, `author`, `subject`).
   - Detects scanned image PDFs without extractable text and throws `EmptyExtractableTextError`.
   - Detects password-protected/encrypted PDFs and throws `EncryptedDocumentError`.
   - Enforces configurable ceilings: `EXTRACTION_MAX_PAGES` (default: 250) and `EXTRACTION_MAX_TEXT_SIZE_BYTES` (default: 10MB).

2. **DOCX Extractor (`mammoth`)**:
   - Industry-standard DOCX parser focusing on document semantic hierarchy.
   - Pre-decompression ZIP Archive Validation & Byte Metering (`validateDocxZipArchive`):
     - Parses the ZIP central directory prior to passing the buffer to Mammoth.
     - Enforces maximum declared and actual decompressed entry limit (`EXTRACTION_MAX_DOCX_DECOMPRESSED_ENTRY_BYTES`, default: 10MB).
     - Decompresses entries with strict `maxOutputLength` using `node:zlib` to prevent unmetered memory allocation and defeat "lying header" ZIP bombs where declared sizes understate actual payloads.
     - Enforces maximum aggregate decompressed size limit (`EXTRACTION_MAX_DOCX_AGGREGATE_DECOMPRESSED_BYTES`, default: 50MB) across all decompressed entries.
     - Enforces maximum entry count ceiling (`EXTRACTION_MAX_DOCX_ENTRY_COUNT`, default: 1000).
     - Strictly rejects path traversal entries (`..` or leading `/`).
   - Extracts raw text preserving paragraphs, lists, and tabular data.
   - Handles empty DOCX documents, throwing `EmptyExtractableTextError`.
   - Validates zip package integrity, throwing `CorruptedDocumentError` on broken archives.
   - Enforces `EXTRACTION_MAX_TEXT_SIZE_BYTES` ceiling via `Buffer.byteLength(text, "utf8")`.

3. **Parser Cancellation Semantics & Limitations**:
   - `AbortSignal` parameters provide **cooperative cancellation checkpoints** before extraction starts, between major phases (download -> proxy -> text -> persistence), and during page iteration loops.
   - Neither `pdfjs-dist` nor `mammoth` accept cancellation tokens inside their core synchronous/asynchronous parsing routines (`getDocumentProxy`, `extractText`, `extractRawText`).
   - In-flight parser routines cannot be preemptively interrupted while executing CPU-bound parsing; the signal is evaluated at the next cooperative event loop checkpoint.
   - Process-level worker isolation (running extractions in disposable worker threads/subprocesses with memory/CPU quotas) is identified as a future production-hardening enhancement.

### 6.3 Secure Storage Retrieval (`DocumentDownloaderService`)

- **Short-Lived Signed URLs**: Generated via Cloudinary private download URL utility (5-minute expiration). Never logged to application logs.
- **Exact Cloudinary Host Allowlist (`isTrustedCloudinaryHost`)**:
  - Restricts accepted hostnames strictly to the exact endpoints generated by Cloudinary SDK: `api.cloudinary.com` (authenticated download endpoint) and `res.cloudinary.com` (authenticated CDN delivery endpoint).
  - Rejects arbitrary subdomains (e.g. `unauthorized.cloudinary.com`), lookalike domain attacks (`evilcloudinary.com`), and trailing domain attacks (`cloudinary.com.attacker.com`).
- **Transport Security, Port & Credential Hygiene**:
  - Enforces TLS (`https:`). Non-HTTPS URLs are rejected immediately.
  - Rejects non-standard explicit ports (e.g. `:8443`).
  - Rejects URLs containing embedded userinfo / credentials (`https://user:pass@...`).
- **SSRF & HTTP Redirect Protection**:
  - Configures `fetch` with `redirect: "error"`.
  - Immediately rejects HTTP 3xx redirects to prevent SSRF vulnerabilities and unauthorized external target accesses.
- **Cryptographic Integrity**: SHA-256 checksum is computed on the downloaded payload and verified against `document.checksum`. Any discrepancy immediately throws `ChecksumMismatchError`.
- **DoS & Size Limits**: Strict byte tracking halts downloads exceeding `EXTRACTION_MAX_FILE_SIZE_BYTES` (default: 20MB).
- **Timeouts**: Bounded by `EXTRACTION_DOWNLOAD_TIMEOUT_MS` (default: 30s) using native `AbortController`.

### 6.4 Single-Copy Text Persistence & BSON Size Safety (`DocumentExtraction`)

Extracted text is stored in a dedicated `document_extractions` collection (`DocumentExtraction` model) rather than on `DocumentModel`:
- **Single-Copy Persistence**: Extracted text is stored **only once** inside the `pages[].text` array. The previous redundant root-level `extractedText` field was removed from the MongoDB document schema.
- **Virtual Text Reconstitution**: A virtual getter `extractedText` dynamically reconstructs the full document text by concatenating `pages[].text` in sequential order (`reconstructText(this.pages)`), providing transparent backwards compatibility for chunking without duplicating stored bytes.
- **MongoDB BSON Limit Safety**: UTF-8 byte limits (`Buffer.byteLength(text, "utf8")`) cap the aggregate text payload at 10MB, which combined with single-copy persistence and BSON metadata overhead stays well below MongoDB's 16MB document size limit (`BSONObjectTooLarge`). Verified via automated BSON serialization tests using `mongoose.mongo.BSON.calculateObjectSize`.
- **Concurrency-Safe Versioning**:
  - Compound unique index `{ documentId: 1, extractionVersion: 1 }` prevents concurrent extraction jobs from generating duplicate version numbers.
  - An atomic retry loop catches duplicate key errors (code 11000) and safely allocates the next version.
  - Deterministic latest-extraction queries sort by `{ extractionVersion: -1, _id: -1 }`.
  - Failed re-extractions preserve the previous successful extraction document.
- **Atomic Lease-Fenced Transactional Persistence & Bounded Lease Extension**:
  - `documentExtractionService.extractDocument()` accepts `jobId`, `leaseToken`, and optional `PersistenceLeaseOptions`.
  - Persistence executes within a MongoDB transaction (`session.withTransaction` with `{ maxCommitTimeMS: 5000 }`).
  - **Exclusive Document Write Lock & Lease Extension**: The transaction executes a conditional `findOneAndUpdate` on `ProcessingJob` matching `{ _id: jobId, leaseToken, status: 'processing', leaseExpiresAt: { $gt: now } }`, atomically setting `lockedAt: now` and extending `leaseExpiresAt: persistenceExpiresAt` (extending by `env.WORKER_LEASE_TTL_MS`, default 30s).
  - In MongoDB WiredTiger snapshot isolation, this conditional write acquires an exclusive document-level write lock, closing the TOCTOU gap. If a concurrent reclaim or stale release occurs, the update matches 0 documents or triggers a `WriteConflict`, immediately aborting the transaction and throwing `WorkerLeaseLostError`.
  - **Bounded Transaction Execution & Safety Margin**: The transaction execution duration is strictly bounded (`maxPersistenceTxMs`, default 15s) and must commit with at least `persistenceSafetyMarginMs` (5s) remaining before `leaseExpiresAt`. If database latency causes the transaction to exceed these bounds, `WorkerLeaseLostError` is thrown before commit, rolling back all writes.
  - **Stale Recovery Protection**: Because `leaseExpiresAt` is extended into the future, the periodic sweeper (`releaseStaleJobs` looking for `leaseExpiresAt <= now`) cannot reclaim the job while the persistence transaction is active.
  - **Heartbeat Concurrency & Safe Write Retries**: Worker heartbeat renewal (`jobQueueService.renewLease`) incorporates retry logic for transient `WriteConflict` and lock waits, preventing heartbeat failures when executed concurrently while the persistence transaction momentarily holds the job write lock.
  - **Documented Bounds & Failure Behavior**: If transaction duration exceeds the configured safety margin or server lifetime limits (`transactionLifetimeLimitSeconds`, default 60s), the transaction aborts cleanly: 0 extraction records are committed and the document status is not advanced.
  - Stale workers whose lease expired or was reclaimed can never commit extraction results or modify document status.
- **Tenant Isolation**: Every extraction document carries `userId` and compound indexes `{ documentId: 1, extractionVersion: -1 }` and `{ userId: 1, documentId: 1 }`.

### 6.5 Honest Intermediate Status Progression

In Phase 4.2, `full_processing` jobs only perform extraction. Marking the document as `completed` would falsely indicate that chunking and embeddings were generated.

- When extraction finishes:
  - `document.processingStatus` transitions to `ProcessingStatus.CHUNKING` (`'chunking'`).
  - `document.pageCount`, `wordCount`, and `characterCount` are updated.
  - `document.processingCompletedAt` remains **unset** (`undefined`).
  - `ProcessingJob.status` transitions to `COMPLETED` with `progress: 35`.
- True document completion (`ProcessingStatus.COMPLETED` and `processingCompletedAt`) is reserved for Phase 4.4 after vector embedding generation.

### 6.6 Error Classification & Retry Policy

| Error Class | Category | Queue Behavior | Document Status |
| :--- | :--- | :--- | :--- |
| `UnsupportedFormatError` | Permanent | Immediately FAILED | `failed` |
| `CorruptedDocumentError` | Permanent | Immediately FAILED | `failed` |
| `ChecksumMismatchError` | Permanent | Immediately FAILED | `failed` |
| `EncryptedDocumentError` | Permanent | Immediately FAILED | `failed` |
| `EmptyExtractableTextError` | Permanent | Immediately FAILED | `failed` |
| `ExtractionSizeLimitExceededError` | Permanent | Immediately FAILED | `failed` |
| `TransientStorageError` (500/502/503/429) | Retryable | Requeued with Bounded Additive Jitter Backoff | In progress (`extracting`/`queued`) |
| `StorageNetworkError` | Retryable | Requeued with Bounded Additive Jitter Backoff | In progress (`extracting`/`queued`) |
| `DownloadTimeoutError` | Retryable | Requeued with Bounded Additive Jitter Backoff | In progress (`extracting`/`queued`) |

---

## 7. Document Chunking Engine Architecture (Phase 4.3.2)

```mermaid
flowchart TD
    Pages[ExtractedPageInput Array] --> Normalizer[Text Normalizer: CRLF, Whitespace, Blank Lines]
    Normalizer --> Splitter[Semantic Splitter: Paragraphs -> Sentences -> Words -> Graphemes]
    Splitter --> Units[SemanticUnit Array: pageNumber, startOffset, endOffset, codePointCount]
    Units --> Chunker[Chunk Window Assembly: targetSizeChars & maxSizeChars Hard Ceiling]
    Chunker --> Overlap[Overlap Calculation: overlapChars with Forward Progress Invariant]
    Overlap --> TailMerge[Final Undersized Merge: minSizeChars]
    TailMerge --> Chunks[ChunkOutput Array: Generation Lineage & Multi-Page Spans]
```

### 7.1 Splitting Hierarchy & Semantic Boundary Precedence
Text chunking prioritizes natural linguistic boundaries to preserve conversational readability and retrieval fidelity:
1. **Paragraphs**: Split on double newlines (`\n\n`). If a paragraph's code point count $\le$ `targetSizeChars`, it forms an atomic unit.
2. **Sentences**: If a paragraph exceeds `targetSizeChars`, it is decomposed into sentences using `Intl.Segmenter(undefined, { granularity: "sentence" })` honoring multilingual punctuation (including Asian `。`, Hindi `।`, Spanish `¿`/`¡`, and Arabic `؟`).
3. **Words**: If an individual sentence exceeds `targetSizeChars`, it is segmented into words via `Intl.Segmenter(undefined, { granularity: "word" })`, grouping words up to `targetSizeChars`.
4. **Grapheme Clusters**: If a single token (e.g. continuous URL, base64 data) exceeds `targetSizeChars`, it is split at grapheme boundaries via `Intl.Segmenter(undefined, { granularity: "grapheme" })`.
5. **Pathological Slicing**: If an individual grapheme cluster exceeds `maxSizeChars` (e.g., Zalgo text with 2,500 combining marks), it is sliced strictly at `maxSizeChars` code points via `sliceByCodePoints`, preventing memory exhaustion or unhandled exceptions.

### 7.2 Unicode Code-Point Metrics, Offsets & Grapheme Clusters
- **Character Counts**: All text sizes and persisted `characterCount` values are calculated using Unicode code points (`for (const _ of text) count++` or `Array.from(text).length`), rather than raw JavaScript UTF-16 code units (`string.length`). Multi-byte surrogate pairs (e.g. emojis `🚀`, `👨‍👩‍👧‍👦`) are treated as individual characters.
- **Normalized Offset Exactness**: For any single-page span `[startOffset, endOffset)`, `sliceByCodePoints(normalizedPageText, startOffset, endOffset)` is guaranteed to strictly match `chunk.text`.
- **Raw Source Offset Mapping**: Chunks and `pageSpans` include `originalStartOffset` and `originalEndOffset` tracking an explicit 1-to-1 code-point map (`normToOrigMap`) back to the raw unnormalized page text in `DocumentExtraction.pages[].text`. Slicing unnormalized page text at `[originalStartOffset, originalEndOffset)` reproduces the exact source span before whitespace normalization.

### 7.3 Overlap & Forward Progress Invariants
- **Context Overlap**: Successive chunks incorporate a trailing context window of up to `overlapChars` code points from the preceding chunk.
- **Exact Suffix/Prefix Alignment**: Overlap between consecutive chunks is contiguous and exact: `chunk[i-1].text.endsWith(overlap)` and `chunk[i].text.startsWith(overlap)`.
- **Forward Progress Guarantee**: The starting unit index $j$ for chunk $N+1$ is strictly greater than the starting unit index $k$ of chunk $N$ ($j > k$). Every chunk advances at least one semantic unit, mathematically preventing infinite loops.

### 7.4 Final Undersized Chunk Merging & Generator Contract
- If the final trailing chunk has `characterCount < minSizeChars`:
  - It is merged into the preceding chunk if the combined size $\le$ `maxSizeChars`.
  - If the document contains only one chunk or if merging would violate `maxSizeChars`, the chunk is preserved as its own standalone chunk. No content is ever discarded.
- **Generator Contract**: `generateChunks()` evaluates `chunkDocument()` in full before yielding. This is required because final undersized chunk merging (`minSizeChars`) necessitates inspecting the last chunk to decide whether to merge it into the preceding chunk.

### 7.5 Page Lineage
- Each chunk preserves original page numbering: `pageStart` and `pageEnd`.
- When a chunk spans multiple pages, `metadata.pageSpans` records the exact `[startOffset, endOffset)` and `[originalStartOffset, originalEndOffset)` for each constituent page.

---

## 8. Worker Integration & End-to-End Document Processing Architecture (Phase 4.3.4)

Milestone 4.3.4 concludes the document processing pipeline by integrating the background job queue, text extraction service, bounded document chunking engine, and generation-based chunk persistence service into the autonomous `DocumentWorker` daemon.

```mermaid
flowchart TD
    subgraph JobAcquisition["1. Job Acquisition & Fencing"]
        Claim[DocumentWorker Poll: claimNextJob] --> CheckLease[Validate Lease Token & Document Ownership]
        CheckLease --> InitProgress[Initialize Progress: 5% - CLAIMED]
    end

    subgraph ExtractionStage["2. Deterministic Extraction Lineage"]
        InitProgress --> CheckExistingExt{Existing Extraction for Job?}
        CheckExistingExt -->|Found: DocumentExtraction(documentId, jobId)| ReuseExt[Reuse Resolved Extraction Record]
        CheckExistingExt -->|Not Found| RunExtraction[documentExtractionService.extractDocument]
        RunExtraction --> SaveExt[Persist DocumentExtraction Record]
        SaveExt --> SetExtractProgress[Progress: 35% - EXTRACTION_COMPLETED]
        ReuseExt --> SetExtractProgress
    end

    subgraph FastRecovery["3. Exact-Generation Cutover Fast-Path"]
        SetExtractProgress --> CheckCompletedGen{checkAlreadyCompletedGeneration?}
        CheckCompletedGen -->|Verified 9-Point Active Lineage| FastComplete[Skip Redundant Generation & Cutover]
    end

    subgraph ChunkingStage["4. In-Memory Bounded Chunking"]
        CheckCompletedGen -->|No Active Generation| SetChunkProgress[Progress: 40% - CHUNKING_STARTED]
        SetChunkProgress --> NormPages[Prepare & Normalize Extracted Pages]
        NormPages --> ChunkDoc[chunkDocument: Paragraphs -> Sentences -> Words -> Graphemes]
        ChunkDoc --> SetGenCompleteProgress[Progress: 55% - CHUNK_GENERATION_COMPLETED]
    end

    subgraph PersistenceStage["5. Fenced Staging & Batch Persistence"]
        SetGenCompleteProgress --> CreateStaging[createStagingGeneration: Status STAGING]
        CreateStaging --> BatchLoop[persistChunksInBatches: 250 chunks/batch with Heartbeat Renewal]
        BatchLoop --> VerifyPayload[Authoritative SHA-256 Payload Hash Verification]
        VerifyPayload --> UpdateBatchProgress[Progress: 55% to 80% - CHUNK_BATCH_PERSISTED]
    end

    subgraph CutoverStage["6. Authoritative Atomic Cutover"]
        UpdateBatchProgress --> ExecCutover[executeCutover: Preflight Fencing + In-Tx Count Check + Doc CAS]
        ExecCutover --> MarkDocCompleted[Update Document: status COMPLETED, chunkCount, activeChunkGenerationId]
        FastComplete --> MarkDocCompleted
        MarkDocCompleted --> CompleteJob[jobQueueService.completeJob with leaseToken: 100%]
    end
```

### 8.1 End-to-End Processing Pipeline Lifecycle
1. **Job Acquisition & Preflight Fencing**:
   - `DocumentWorker` polls `jobQueueService.claimNextJob(workerId)`.
   - On claiming, preflight validation confirms the target `Document` exists, matches the job's `tenantId`, and that the job's `leaseToken` and `leaseExpiresAt` are authoritatively valid.
   - Initial progress is reported at 5% (`CLAIMED`).
2. **Deterministic Extraction Resolution & Lineage Pinning**:
   - For `FULL_PROCESSING` and `TEXT_EXTRACTION` jobs, the worker checks if a valid extraction record already exists for `{ documentId, jobId }`.
   - Supported extraction formats are strictly PDF (`application/pdf`) and DOCX (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`). Unsupported formats (such as raw text, Markdown, JSON, CSV) are rejected safely by `ExtractorFactory` with `UnsupportedFormatError`.
   - If present (from an interrupted prior attempt or previous step), it reuses the extraction record without re-downloading or re-parsing the file.
   - If missing, `documentExtractionService.extractDocument()` runs and persists the extraction.
   - Progress advances to 35% (`EXTRACTION_COMPLETED`). Document processing status transitions to `extracting`.
3. **Deterministic In-Memory Bounded Chunking**:
   - Extracted pages are normalized and partitioned into bounded semantic chunks via `chunkDocument()`.
   - Generates pure chunker output in memory with zero database side-effects to derive the authoritative `expectedChunkCount` (`rawChunks.length`).
   - If total chunks exceed `MAX_CHUNKS_PER_DOCUMENT` (10,000) or validation fails, a permanent `ChunkingValidationError` is thrown, halting retry loops immediately.
4. **Exact-Generation Recovery Fast-Path**:
   - The worker executes `chunkPersistenceService.checkAlreadyCompletedGeneration({ job, expectedChunkCount: rawChunks.length, targetExtractionVersion, targetExtractionId })`.
   - If an unacknowledged cutover previously committed before a worker crash or ambiguous timeout, the 9-point verification succeeds. It independently verifies the document active pointer, generation `jobId`, `extractionId`, `extractionVersion`, expected chunk count, and database scalar parity (`countDocuments`). The worker skips duplicate chunk generation, avoids duplicate persistence, marks the document completed, and completes the job immediately at 100%.
5. **Staging Generation Creation & Resumption**:
   - `chunkPersistenceService.createStagingGeneration()` creates or recovers a `STAGING` generation pinned to `{ documentId, jobId, extractionId, extractionVersion }` with `expectedChunkCount`.
   - If a staging generation already exists for this exact job and extraction lineage, it is safely resumed.
6. **Lease-Fenced Batch Persistence**:
   - Chunks are persisted in batches (default: 250 chunks/batch) via `chunkPersistenceService.persistChunkBatch()`.
   - Each batch executes inside a multi-document ACID transaction that conditionally writes and fences `ProcessingJob` matching `{ _id: jobId, leaseToken, status: PROCESSING, leaseExpiresAt: { $gt: txNow + safetyMarginMs } }`.
   - Each batch persists with SHA-256 payload hashing (`payloadHash`). Existing chunks with identical hashes are skipped idempotently; conflicting hashes trigger a permanent `PayloadHashMismatchError`.
   - The transaction verifies that execution did not encroach on the safety margin before commit.
   - Monotonic progress scales truthfully from 55% to 80% as chunk batches persist.
7. **Authoritative Atomic Cutover**:
   - `chunkPersistenceService.executeCutover()` executes inside a MongoDB multi-document ACID transaction:
     - Transactionally fences and extends the worker lease on `ProcessingJob` with `{ _id: jobId, leaseToken, status: PROCESSING, leaseExpiresAt: { $gt: txNow + safetyMarginMs } }`.
     - In-transaction scalar count validation verifies `countDocuments` strictly matches `expectedChunkCount`.
     - Supersedes any prior active generation (`status: "superseded"`), freeing the partial unique index slot.
     - Promotes the staging generation to `status: "active"`.
     - Executes a Compare-And-Swap (CAS) update on the parent `DocumentModel`, updating `activeChunkGenerationId`, `activeExtractionVersion`, and `chunkCount`.
   - Progress reaches 90% (`GENERATION_CUTOVER`).
8. **Document & Job Completion**:
   - Document status is updated to `completed` with `completedAt = now` and progress 100%.
   - `jobQueueService.completeJob(jobId, workerId, leaseToken, { progress: 100 })` is invoked with lease fencing.
   - The background heartbeat loop terminates cleanly.

---

### 8.2 Document and Job State Machine Transitions

| Pipeline Stage | Job Status | Job Progress | Document Processing Status | Active Generation State |
| :--- | :--- | :--- | :--- | :--- |
| **Enqueued** | `queued` | 0% | `queued` | None (0 active) |
| **Claimed** | `processing` | 5% | `processing` / `extracting` | None (0 active) |
| **Extraction Running** | `processing` | 20% | `extracting` | None (0 active) |
| **Extraction Completed** | `processing` | 35% | `extracting` / `chunking` | None (0 active) |
| **Chunking Started** | `processing` | 40% | `chunking` | None (0 active) |
| **Chunking Generated** | `processing` | 55% | `chunking` | None (0 active) |
| **Batches Persisting** | `processing` | 55% – 80% | `chunking` | `STAGING` (0 active) |
| **Cutover Executed** | `processing` | 90% | `chunking` | `ACTIVE` (1 active) |
| **Fully Completed** | `completed` | 100% | `completed` | `ACTIVE` (1 active) |
| **Retryable Failure** | `queued` | Retained (Monotonic) | Prior Valid Status | `STAGING` (Unchanged) |
| **Permanent Failure** | `failed` | Failure Progress | `failed` | `STAGING` / `FAILED` |

#### State Invariants:
1. **Monotonic Progress Guarantee**: Job progress never decrements across retries or intermediate stages.
2. **Truthful Document Status**: A document is never marked `completed` unless generation cutover has succeeded and `document.activeChunkGenerationId` matches the active generation.
3. **At Most One Active Generation**: The partial unique index `{ documentId: 1, status: 1 }` with `{ status: "active" }` enforces that a document has **at most one** active generation (0 or 1, never 2 or more). Before cutover, a document has 0 active generations. During cutover, any existing active generation is transitioned to `SUPERSEDED` before the new generation is promoted to `ACTIVE`.

---

### 8.3 Authoritative Lease Fencing, Completion & Failure Fencing

Every state-mutating operation verifies lease ownership and validity:
- **Token Propagation**: The unique `leaseToken` generated during `claimNextJob` is passed down to `documentProcessingJobHandler`, `renewLease`, `persistChunkBatch`, `executeCutover`, `completeJob`, and `failJob`.
- **In-Transaction Conditional Fencing**: `persistChunksInBatches`, `executeCutover`, `completeJob`, and `failJob` execute conditional writes on `ProcessingJob` inside multi-document ACID transactions:
  ```ts
  {
    _id: jobObjectId,
    leaseToken: params.leaseToken,
    status: JobStatus.PROCESSING,
    leaseExpiresAt: { $gt: new Date(txNow.getTime() + safetyMarginMs) }
  }
  ```
- **Post-Execution Pre-Commit Safety Check**: Both batch persistence and cutover verify that remaining lease time exceeds `safetyMarginMs` before committing the session.
- **Enforced Lease Expiry in `completeJob`**: `completeJob` executes within an ACID transaction requiring an unexpired lease `{ leaseExpiresAt: { $gt: now + safetyMarginMs } }` in addition to exact `jobId`, `leaseToken`, and `status: PROCESSING`. An expired worker is rejected even with matching `leaseToken`. If the conditional write fails, 0 updates commit and the document status is never modified separately.
- **Atomic, Lease-Fenced `failJob`**: `failJob` runs within an ACID transaction verifying the exact `jobId`, `leaseToken`, `status: PROCESSING`, and valid unexpired lease. If the worker lost its lease or expired, `findOneAndUpdate` returns `null` and 0 job or document mutations occur.
- **Post-Cutover Document Failure Protection**: Document status transition inside `failJob` uses the condition `{ _id: failed.documentId, processingStatus: { $ne: ProcessingStatus.COMPLETED } }`. If cutover has already committed the document as `COMPLETED`, a subsequent failure in the worker attempt cannot demote or overwrite the document status to `FAILED`.

---

### 8.4 Deep Content Exact-Generation Recovery Verification

In `checkAlreadyCompletedGeneration`, recovery verification goes beyond count and lineage checks to verify exact chunk content and metadata fidelity:
1. **Lineage Checks**: Asserts matching `documentId`, `activeGenerationId`, `tenantId`, `jobId`, and `extractionId`.
2. **Count Reconciliation**: Verifies that `stagedChunkCount === expectedChunkCount === DocumentChunk.countDocuments()`.
3. **Cursor-Streamed Content & Metadata Verification**:
   - Streams all persisted chunks sorted by `chunkIndex: 1`.
   - Verifies sequential `chunkIndex` (0 to $N-1$).
   - Recomputes the canonical SHA-256 payload hash of the persisted chunk (`computeChunkPayloadHash`) and verifies it matches `chunk.metadata.payloadHash`.
   - When regenerated expected chunks (`expectedChunks`) are provided, derives the canonical payload hash for the expected chunk and asserts that `persistedHash === expectedHash`.
   - Rejects recovery if any chunk content, text, offsets (`originalStartOffset`, `originalEndOffset`), page spans, section/heading metadata, or extraction lineage differ.

---

### 8.5 Crash Recovery & Idempotency Matrix (Scenarios A through H)

| Scenario | Crash Point | State at Recovery | Recovery Mechanism & Invariants |
| :--- | :--- | :--- | :--- |
| **Scenario A** | Crash before extraction starts | Job `processing`, expired lease; no extraction record. | Reclaimed by sweeper; retried worker starts extraction cleanly. No partial generation created. |
| **Scenario B** | Crash after extraction completes | Extraction record exists; no chunks or staging generation. | Retried worker resolves existing extraction via `{ documentId, jobId }`. Reuses extraction without duplicate storage fetch/parse. |
| **Scenario C** | Crash during in-memory chunking | Extraction exists; no staging generation. | Retried worker safely re-runs deterministic chunking. Memory discarded cleanly on crash. |
| **Scenario D** | Crash after some batches persist | Staging generation exists; subset of chunks in DB. | Retried worker loads existing staging generation. Idempotent batch persistence skips existing identical chunks via SHA-256 payload matching without inflating `stagedChunkCount`. |
| **Scenario E** | Crash after all batches persist, before cutover | All chunks in DB; generation remains `STAGING`; document pointer untouched. | Retried worker verifies existing staging generation and chunk counts. Proceeds directly to cutover without duplicate persistence. |
| **Scenario F** | Cutover committed in DB, worker crashes before `completeJob` | Generation is `ACTIVE`; document points to generation; job still `processing`. | `checkAlreadyCompletedGeneration` validates lineage, counts, and deep chunk payload hashes. Bypasses generation creation and cutover, marks document completed, and calls `completeJob` at 100%. |
| **Scenario G** | Worker lease expires (heartbeat stalled, reclaimed by Worker B) | Worker A holds stale `leaseToken`; Worker B claims job with new `leaseToken`. | Worker A's next batch or cutover attempt throws `LeaseFencingError`. Worker B resumes and safely completes the job. |
| **Scenario H** | Permanent processing failure (e.g. `ChunkingValidationError`, hash mismatch) | Corrupted data or invalid input. | Tagged with `isPermanent = true`. Job marked `failed` immediately without retrying; document status set to `failed`. Existing active generation (if any) is preserved untouched. |

---

### 8.6 Transition to Phase 4.4

Phase 4.3 concludes with active chunk generations stored in `chunk_generations` and `document_chunks`. Phase 4.4 builds upon this by taking active chunk generations and generating vector embeddings.

---

## 9. Vector Embedding Pipeline & Storage Architecture (Phase 4.4)

Milestone 4.4 completes the embedding foundation by establishing an autonomous, versioned, retry-safe embedding pipeline.

### 9.1 Embedding Lifecycle & Data Models
- **`EmbeddingGeneration` (`embedding_generations`)**: Explicit generation record pinned to `{ documentId, chunkGenerationId, embeddingProfileId }`.
  - Lifecycle: `STAGING` -> `ACTIVE` -> `SUPERSEDED` / `FAILED` / `ABANDONED`.
  - Partial unique index: `{ documentId: 1, embeddingProfileId: 1, status: 1 }` with `{ status: "active" }` enforces at most one active generation per document and profile.
- **`DocumentEmbedding` (`document_embeddings`)**: Dedicated vector collection holding dense float arrays, preventing chunk collection bloat.
  - Unique compound index: `{ documentId: 1, embeddingGenerationId: 1, chunkIndex: 1 }`.
  - Multi-tenancy index: `{ userId: 1, documentId: 1 }`.

### 9.2 Embedding Profile & Identity
Canonical identity string: `provider:model:dimensions:version` (e.g. `openai:text-embedding-3-small:1536:v1`).
- Guarantees that vector search spaces are mathematically isolated.
- Enables multiple embedding profiles to coexist for the same document without collisions.

### 9.3 Provider Architecture
- Decoupled `IEmbeddingProvider` contract.
- `OpenAIEmbeddingProvider` using official SDK (`text-embedding-3-small`, 1536 dims).
- `MockEmbeddingProvider` for deterministic, zero-cost, network-free automated tests.
- Comprehensive retry classification: HTTP 429 (`isRetryable: true`), 5xx/transient (`isRetryable: true`), 4xx/auth (`isPermanent: true`).

### 9.4 Crash Recovery Matrix (Scenarios A through K)
Covers all recovery scenarios from pre-request crashes, in-batch transactional rollback, lease expiration, active generation changes, to multi-profile co-existence and rate-limit recovery. Detailed in `docs/EMBEDDING_ARCHITECTURE.md`.

---

## 10. Semantic Vector Search & Traceable Retrieval (Phase 4.5)

Phase 4.5 establishes the semantic vector search and traceable document chunk retrieval pipeline:
- Active generation resolver (`active-generation-resolver.service.ts`): resolves current active embedding generation per document, enforces tenant isolation, soft-delete filtering, and 1536-dim profile compatibility.
- Query embedding service (`query-embedding.service.ts`): canonical whitespace trimming, query length bounding, token estimation, and profile-based vector generation (query vectors are never stored in the database).
- Atlas Vector Search pipeline (`vector-search.service.ts`): `$vectorSearch` with mandatory pre-filtering (`userId`, `embeddingProfileId`, `embeddingGenerationId`), score projection, and secure joins to `document_chunks` and `documents`.
- Retrieval service (`retrieval.service.ts`): orchestrates end-to-end retrieval with deterministic tie-breaking (`score desc, documentId asc, chunkIndex asc, chunkId asc`), sanitizing internal vectors, hashes, and storage paths.
- Endpoint: `POST /api/v1/search/semantic`.

---

## 11. RAG Context Assembly & Grounded Answer Generation (Phase 4.6)

Phase 4.6 completes the end-to-end RAG answer generation pipeline:

### 11.1 Pipeline Flow
Authenticated user
-> Question validation & bounding
-> Query embedding & profile resolution
-> Existing Phase 4.5 semantic retrieval
-> Early Insufficient-Evidence Gate (if 0 chunks or all < minScore)
-> Context assembly & budget enforcement
-> LLM provider execution (structured JSON output)
-> Strict citation validation against context source registry
-> Grounded answer API response

### 11.2 LLM Provider Abstraction
- Clean separation from embedding provider contracts (`ILLMProvider`).
- Providers:
  1. `OpenAILLMProvider`: Official OpenAI SDK (`openai: ^7.56.0`), calling `chat.completions.create` with `response_format: { type: "json_object" }`, zero temperature for strict determinism, and robust status normalization (`LLMRateLimitError`, `LLMTransientError`, `LLMTimeoutError`, `LLMConfigurationError`, `LLMOutputValidationError`).
  2. `MockLLMProvider`: Deterministic, zero-cost, network-free mock provider supporting custom answer scenarios, simulated provider errors, and dynamic grounded responses.
- `LLMProviderFactory`: Dependency injection and provider resolution.

### 11.3 Context Assembly Service (`context-assembly.service.ts`)
- Preserves relevance ranking from Phase 4.5 retrieval.
- Exact deduplication of chunk IDs and identical content.
- Enforces strict limits: `RAG_MAX_CONTEXT_CHUNKS` (default 10) and `RAG_MAX_CONTEXT_TOKENS` (default 3000 tokens).
- Conservative token estimator: `Math.ceil(text.length / 3.5)`.
- Sequential stable source identifiers: `[S1]`, `[S2]`, `[S3]`...
- Clear delimiter boundaries per source (`--- BEGIN SOURCE [S1] ---` ... `--- END SOURCE [S1] ---`) protecting against prompt injection embedded in untrusted document text.

### 11.4 Grounding, Citation Validation & Insufficient Evidence
- Grounding: System instructions separate trusted instructions from untrusted document context, enforcing that answers cite only supplied sources and never extrapolate.
- Citation Validation: Every citation in the model output must reference a valid source ID present in the context `sourceRegistry`. Unknown or fabricated citations are strictly rejected with HTTP 422 (`CitationValidationError`).
- Verified Citation Metadata: Returned citations contain only verified metadata (`sourceId`, `documentId`, `documentName`, `chunkId`, `pageStart`, `pageEnd`, `section`, `heading`, `snippet`). No raw vectors, hashes, storage paths, signed URLs, credentials, or private model keys are exposed.
- Insufficient Evidence: If 0 chunks are retrieved or all fall below `minScore`, the LLM is never called; an honest insufficient evidence response is returned immediately.

### 11.5 API Endpoint
- Route: `POST /api/v1/answers`
- Input: `{ query, documentIds?, topK?, minScore?, profileId? }`
- Output: `{ success: true, message: "...", data: { answer, insufficientEvidence, citations, retrieval: { retrievedChunks, usedChunks } } }`

---

## 12. Deferred Capabilities (Future Phases)

The following capabilities are deliberately out of scope for Phase 4.6 and deferred to future milestones:
- Multi-turn conversational memory and chat history persistence (`conversations`, `messages`).
- Streaming token responses (Server-Sent Events / WebSockets).
- Optical Character Recognition (OCR) for scanned PDFs and images.
- BM25 keyword search and hybrid sparse-dense reciprocal rank fusion (RRF).
- Cross-encoder reranking.
- Agentic document operations and external web retrieval.
- Live Atlas Vector Search index provisioning in production cluster.


