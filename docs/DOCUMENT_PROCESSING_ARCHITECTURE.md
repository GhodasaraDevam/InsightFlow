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


