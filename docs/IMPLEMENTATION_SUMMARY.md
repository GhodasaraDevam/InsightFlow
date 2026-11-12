# InsightFlow — Implementation Summary

## Overview
InsightFlow is an enterprise-grade AI-powered document intelligence platform built with Node.js, Express, TypeScript, and MongoDB Atlas.

---

## Completed Milestones

### Milestone 1: Database Architecture & Data Models
- Designed and implemented Mongoose schemas and strict TypeScript models for:
  - `User`, `Session`, `DocumentModel`, `DocumentChunk`, `Conversation`, `Message`, `ProcessingJob`.
- Configured MongoDB Atlas indexes, compound indexes, and pre-query soft-deletion filters (`isDeleted: false`).

### Milestone 2: Authentication & Authorization System
- Secure user registration with bcrypt password hashing (12 rounds) and email normalization.
- Dual JWT authentication architecture (15m Access Token, 7d HttpOnly Refresh Token).
- Refresh token rotation with atomic concurrency handling and token family reuse detection.
- Complete session invalidation (`logout`, `logout-all`) with in-memory TTL revocation cache.
- Role-based authorization (`requireRole` middleware) and CSRF protection.

### Milestone 3: Document Upload & Cloudinary Storage
- Authenticated raw document uploads for PDF and DOCX files up to 20 MB.
- Deep binary content validation (PDF magic bytes `%PDF-` / `%%EOF`; DOCX OPC ZIP packaging and XML schemas).
- Zip bomb decompression safeguards (2 MB decompressed entry limit).
- Compensating rollback destroying orphaned Cloudinary assets on database persistence failure.
- Multi-tenant document listing, metadata inspection, temporary signed download URLs, and soft-deletion.

---

## Milestone 4: Document Processing Pipeline

### Phase 4.1: Background Job Infrastructure
Phase 4.1 establishes the asynchronous queue engine and worker process utilizing MongoDB Atlas without external queue dependencies (Redis/BullMQ).

#### 1. Components Implemented
- **Schema & Model Extensions (`ProcessingJob`)**:
  - Added worker leasing fields: `lockedBy`, `leaseToken`, `lockedAt`, `leaseExpiresAt`.
  - Added duplicate prevention field: `activeKey` (`${documentId}:${jobType}`).
  - Created partial unique index `{ activeKey: 1 }` with `{ partialFilterExpression: { activeKey: { $type: "string" } } }`.
  - Added compound polling and recovery indexes: `{ status: 1, nextRetryAt: 1, createdAt: 1 }` and `{ status: 1, leaseExpiresAt: 1 }`.
- **Job Queue Service (`JobQueueService`)**:
  - `enqueueJob`: Atomic job insertion with duplicate prevention handling E11000 conflicts.
  - `claimNextJob`: Atomic FIFO claiming using single-document `findOneAndUpdate` with unique `leaseToken`.
  - `renewLease`: Lease heartbeat renewal verifying unexpired active lease.
  - `completeJob`: Completion conditioned on active `leaseToken`, updating Document status to `completed`.
  - `failJob`: Conditional failure handling supporting terminal failures (permanent error or exhausted retries) and retryable backoff with jitter.
  - `releaseStaleJobs`: Crash recovery sweeper requeuing or failing expired leases safely under concurrent execution.
- **Standalone Background Worker (`DocumentWorker`)**:
  - Executable entry point (`src/workers/document-worker.ts`) runnable via `npm run worker` or `npm run dev:worker`.
  - Configurable polling interval, lease TTL, heartbeat interval, concurrency, and stale recovery interval.
  - Graceful shutdown handlers for `SIGTERM` and `SIGINT` with in-flight task drain.
  - Default Phase 4.1 scaffold handler clearly reporting that extraction, chunking, and embeddings belong to subsequent phases.
- **Environment Configuration**:
  - Extended Zod schema with `WORKER_POLL_INTERVAL_MS`, `WORKER_LEASE_TTL_MS`, `WORKER_HEARTBEAT_INTERVAL_MS`, `WORKER_CONCURRENCY`, `WORKER_STALE_RECOVERY_INTERVAL_MS`.
- **Database Connection Management**:
  - Added `disconnectDatabase` to `src/config/database.ts` for clean worker shutdown.
- **Upload Integration**:
  - Integrated `jobQueueService.enqueueJob` into `DocumentService.uploadDocument` to preserve existing contracts while enforcing deduplication.

#### 2. Verification & Test Metrics
- **Total Test Suites**: 27 test suites.
- **Total Tests**: 81 passing tests (0 failures, 0 skipped).
- **Phase 4.1 New Tests**: 18 automated tests in `tests/job-queue.test.ts` covering:
  1. Enqueue with activeKey.
  2. Duplicate active job prevention.
  3. Strict FIFO ordering.
  4. Concurrent worker race claiming.
  5. `nextRetryAt` scheduling.
  6. Lease renewal.
  7. Rejection of renewal for expired leases.
  8. Job completion and Document status updates.
  9. Rejection of stale worker completion attempts.
  10. Transient error exponential backoff.
  11. Permanent error terminal failure.
  12. Maximum attempts exhaustion.
  13. Crash recovery (requeuing unexhausted jobs).
  14. Crash recovery (failing exhausted jobs).
  15. Concurrent crash recovery safety.
  16. Worker polling and default scaffold failure reporting.
  17. Worker custom handler completion.
  18. Worker graceful shutdown.
- **TypeScript Compilation**: `tsc --noEmit` and `tsc -p tsconfig.json` exit with code 0 and zero errors or warnings.

---

### Phase 4.2: PDF and DOCX Text Extraction (Current Phase)
Phase 4.2 implements the document extraction layer, integrating format-specific extractors, secure Cloudinary download verification, extracted text persistence, worker handler integration, and honest intermediate pipeline status progression.

#### 1. Components Implemented & Security Hardening
- **Dependencies & Type Declarations**:
  - Installed `unpdf` (^2.1.0) and `mammoth` (^1.13.0).
  - Created strict ambient declarations in `src/types/mammoth.d.ts`.
- **Environment Configuration (`env.ts`)**:
  - `EXTRACTION_MAX_FILE_SIZE_BYTES` (default: 20MB)
  - `EXTRACTION_MAX_PAGES` (default: 250)
  - `EXTRACTION_MAX_TEXT_SIZE_BYTES` (default: 10MB)
  - `EXTRACTION_DOWNLOAD_TIMEOUT_MS` (default: 30000ms)
  - `EXTRACTION_TIMEOUT_MS` (default: 45000ms)
  - `EXTRACTION_MAX_DOCX_DECOMPRESSED_ENTRY_BYTES` (default: 10MB)
  - `EXTRACTION_MAX_DOCX_AGGREGATE_DECOMPRESSED_BYTES` (default: 50MB)
  - `EXTRACTION_MAX_DOCX_ENTRY_COUNT` (default: 1000)
- **Error Taxonomy (`document-extraction.errors.ts`)**:
  - Permanent failures (extend `PermanentJobError`): `UnsupportedFormatError`, `CorruptedDocumentError`, `ChecksumMismatchError`, `EncryptedDocumentError`, `EmptyExtractableTextError`, `ExtractionSizeLimitExceededError`, `PermanentExtractionError`.
  - Retryable failures: `DownloadTimeoutError`, `StorageNetworkError`, `TransientStorageError`.
- **Single-Copy Persistence & BSON Size Safety (`document-extraction.model.ts`)**:
  - Stores extracted text exclusively in `pages[].text` array; removed redundant root `extractedText` field from database documents.
  - Implemented virtual getter `extractedText` with `{ virtuals: true }` reconstructing document text via `reconstructText()`.
  - Enforced unique compound index `{ documentId: 1, extractionVersion: 1 }`.
  - Retained tenant index `{ userId: 1, documentId: 1 }`.
  - Exported through `src/models/index.ts`.
- **Text & Extraction Utilities (`text-utils.ts`)**:
  - `countCharacters`, `countWords`, `hasMeaningfulText`.
  - `countUtf8Bytes`: Measures exact UTF-8 byte length via `Buffer.byteLength(text, "utf8")`.
  - `reconstructText`: Deterministically reassembles text across sorted pages.
- **Format-Specific Extractors (`extractors/`)**:
  - `IDocumentExtractor` contract interface.
  - `PdfExtractor`: Uses `getDocumentProxy()` for preflight page limit verification before page parsing; passes proxy to `extractText(proxy, { mergePages: false })`; validates aggregate UTF-8 byte limits during iteration; handles password protection and image-only scans. Cooperative cancellation checkpoints before and after parsing operations.
  - `DocxExtractor`: Performs pre-decompression ZIP central directory and actual decompressed-byte metering via `zlib.inflateRawSync` with `maxOutputLength`. Enforces entry count (<1000), single entry size (<10MB), aggregate decompressed size (<50MB), path traversal (`..`, `/`), and lying metadata defense. Extracts text via `mammoth.extractRawText`; validates aggregate UTF-8 byte limit.
  - `extractorFactory`: Case-insensitive MIME and extension resolution.
- **Secure Document Downloader (`document-downloader.service.ts`)**:
  - Short-lived signed URLs via Cloudinary private download utility. Signed URLs are never logged.
  - `isTrustedCloudinaryHost`: Exact allowlist restricted strictly to `api.cloudinary.com` and `res.cloudinary.com`. Rejects arbitrary subdomains, lookalike domains (`evilcloudinary.com`), and trailing domain attacks.
  - Non-standard explicit port rejection (e.g. `:8443`) and embedded URL credential rejection (`https://user:pass@...`).
  - SSRF defense: Configures `fetch` with `redirect: "error"`, rejecting 3xx redirects.
  - Enforces `EXTRACTION_MAX_FILE_SIZE_BYTES` stream limit and cryptographic SHA-256 match.
  - Timeout protection via `AbortController`.
- **Pipeline Orchestration Service (`document-extraction.service.ts`)**:
  - Tenant validation and ownership confirmation.
  - Atomic version allocation retry loop handling E11000 duplicate key collisions.
  - Deterministic latest extraction selection sorting by `{ extractionVersion: -1, _id: -1 }`.
  - Preserves previous successful extraction on failed re-extractions.
  - Atomic lease-fenced persistence: MongoDB transaction executes a conditional `findOneAndUpdate` on `ProcessingJob` matching `{ _id: jobId, leaseToken, status: 'processing', leaseExpiresAt: { $gt: now } }`, updating `lockedAt: now`. Acquires exclusive write lock in WiredTiger session, closing TOCTOU race and throwing `WorkerLeaseLostError` if lease was lost or reclaimed.
  - Transitions `document.processingStatus` to `chunking` (`ProcessingStatus.CHUNKING`).
  - Leaves `document.processingCompletedAt` unset (truthful intermediate state).
- **Worker & Queue Extension**:
  - Passed `job.leaseToken` to `documentExtractionService.extractDocument()` from `documentExtractionJobHandler`.
  - Updates job progress to 35 on extraction completion.

#### 2. Verification & Test Metrics
- **Total Test Suites**: 35 test suites.
- **Total Tests**: 130 passing tests (0 failures, 0 skipped).
- **Phase 4.2 New Tests**: 49 automated tests in `tests/document-extraction.test.ts` covering:
  1. UTF-8 character counting.
  2. Whitespace-aware word counting.
  3. Meaningful text detection & zero-width space filtering.
  4. UTF-8 byte counting (`countUtf8Bytes`).
  5. Multi-page text reconstruction (`reconstructText`).
  6. Actual BSON serialization size verification (10 MB text serializes < 16 MB, omits virtuals).
  7. Extractor resolution by PDF MIME type.
  8. Extractor resolution by .pdf extension.
  9. Extractor resolution by DOCX MIME type.
  10. Extractor resolution by .docx extension.
  11. Rejection of unsupported file formats.
  12. Single-page PDF text and metadata extraction.
  13. Multi-page PDF text extraction with page array preservation.
  14. Rejection of image-only / blank scanned PDFs (`EmptyExtractableTextError`).
  15. Rejection of corrupted PDF binary data (`CorruptedDocumentError`).
  16. PDF preflight page count check (rejects before extracting pages).
  17. PDF aggregate UTF-8 text size ceiling enforcement.
  18. DOCX single/multiple paragraph text extraction.
  19. DOCX table text extraction.
  20. Rejection of empty DOCX documents.
  21. Rejection of corrupted DOCX zip archives.
  22. Rejection of DOCX with path traversal archive entries (`..`, `/`).
  23. Rejection of DOCX with entries exceeding single decompressed entry limit (declared metadata).
  24. Rejection of DOCX with understated uncompressed size when actual decompressed output exceeds entry limit (lying metadata defense).
  25. Rejection of DOCX whose actual aggregate decompressed output exceeds aggregate limit.
  26. Rejection of DOCX with excessive entry count.
  27. Verifies Mammoth is never invoked when preflight or decompression validation fails.
  28. Exact Cloudinary host validation accepting `api.cloudinary.com` and `res.cloudinary.com`.
  29. Strict rejection of arbitrary subdomains, lookalike and invalid Cloudinary domains.
  30. Rejection of non-HTTPS download URLs.
  31. Rejection of non-standard explicit ports in download URLs.
  32. Rejection of embedded credentials in download URLs.
  33. Secure download with matching SHA-256 checksum verification.
  34. Rejection of HTTP redirects to defend against SSRF.
  35. Rejection of SHA-256 checksum mismatch.
  36. Download timeout handling (`DownloadTimeoutError`).
  37. Single-copy persistence: `extractedText` is virtual and NOT duplicated in MongoDB.
  38. Multibyte Unicode text preservation (Gujarati script).
  39. Concurrent extraction requests safely allocate unique version numbers.
  40. Failed re-extraction preserves previous successful extraction.
  41. Tenant isolation (User B cannot access or run extraction for User A's document).
  42. Worker processes PDF document extraction job end-to-end.
  43. Stale worker persistence rejection: stale worker cannot persist or modify document (`WorkerLeaseLostError`).
  44. Atomic lease fencing concurrency: Worker A at transactional boundary cannot commit stale data when Worker B reclaims job, serializing through MongoDB conditional update.
  45. Worker marks job and document FAILED on permanent extraction error.
  46. Worker preserves retry capability on transient storage error.
  47. Bounded persistence lease: Lease close to expiry is atomically extended, preventing stale recovery during protected window.
  48. Bounded transaction safety: Transaction exceeding its configured bound aborts cleanly without committing extraction or document update.
  49. Heartbeat concurrency during persistence: Worker heartbeat renewal safely interacts with in-flight persistence transaction.
- **TypeScript Compilation & Test Verification**:
  - `npm run typecheck` (`tsc --noEmit` on `src/`): exits 0 with zero errors.
  - `npm run typecheck:tests` (`tsc -p tsconfig.test.json --noEmit` on `src/` and `tests/`): exits 0 with zero errors.
  - `npm run build` (`tsc -p tsconfig.json`): exits 0 with zero errors.
- **Terminology Alignment**:
  - Corrected queue retry/backoff description from "Full Jitter" to "Bounded Additive Jitter" across architecture documentation and comments, matching the exact implementation $\min(\text{cap}, \text{base} \cdot 2^{\text{attempts}-1}) + \text{random}(0, 0.25 \times \text{expDelay})$.

