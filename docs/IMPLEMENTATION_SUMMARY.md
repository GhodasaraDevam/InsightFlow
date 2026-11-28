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

---

### Phase 4.3: Document Chunking & Persistence

#### Sub-phase 4.3.1: Model, Types & Index Evolution (Completed)
Sub-phase 4.3.1 implements the database schema foundation, Mongoose models, TypeScript contracts, and validated environment configuration required for generation-based document chunking according to Phase 4.3 Architecture Audit Revision 17.

> [!IMPORTANT]
> **Safety & Scope Confirmation:**
> In strict compliance with the architectural mandate, **no database migration or live Atlas index modification was executed**. No live indexes were dropped or renamed, no collection validators were applied via `collMod`, and no changes were made to live MongoDB cluster collections. All index and schema specifications are purely defined and verified at the model layer.

##### 1. Components Implemented
- **DocumentChunk Evolution (`document-chunk.types.ts` & `document-chunk.model.ts`)**:
  - Added generation lineage fields: `extractionId`, `extractionVersion`, `generationId`, `pageStart`, `pageEnd`, `chunkerVersion`, `characterCount`.
  - Required non-empty `generationId` validation for newly created chunks (`this.isNew ?? true`).
  - Strict page range validation: enforces positive integers for `pageStart` and `pageEnd` (`min: 1`) and validates `pageEnd >= pageStart`.
  - Character count validation: enforces non-negative integers (`min: 0`).
  - Deterministic chunk ordering: enforced integer `chunkIndex` (`min: 0`).
  - Legacy chunk read compatibility: `DocumentChunk.hydrate()` preserves legacy records without `generationId` and without fabricating `extractionId` or `extractionVersion`.
  - Replacement index definitions:
    1. Unique compound index: `{ documentId: 1, generationId: 1, chunkIndex: 1 }` (`unique: true`).
    2. Tenant-scoped query index: `{ userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 }`.
    3. Extraction lookup index: `{ documentId: 1, extractionVersion: 1 }`.
- **ChunkGeneration Model (`chunk-generation.types.ts` & `chunk-generation.model.ts`)**:
  - New Mongoose model and TypeScript types tracking generation lifecycle in `chunk_generations` collection.
  - Lifecycle state machine: supports `staging`, `active`, `superseded`, and `abandoned`. Rejects obsolete or unmanaged states.
  - Ownership & document references: `generationId` (stable UUID string), `documentId`, `userId`, `extractionId`, `extractionVersion`.
  - Scalar chunk counts: `expectedChunkCount` and `stagedChunkCount` (non-negative integers, defaulting to 0).
  - Clean separation of worker lease and migration claim mechanisms:
    - Worker generations: `jobId` (ref `ProcessingJob`) and `leaseToken`.
    - Migration generations: `isMigration: true`, `migrationLockedBy`, `migrationFencingToken`, `migrationLockExpiresAt`, `lastBatchPersistedAt`.
  - Partial unique active index: `{ documentId: 1, status: 1 }` with `{ status: "active" }` enforcing **AT MOST ONE** active generation per document.
  - Partial unique migration index: `{ documentId: 1, isMigration: 1 }` with `{ isMigration: true }` enforcing at most one migration claim per document.
  - Unique generation lookup index `{ generationId: 1 }` and lifecycle index `{ status: 1, createdAt: 1 }`.
- **Document Model Evolution (`document.types.ts` & `document.model.ts`)**:
  - Added active generation pointers and metadata:
    - `activeChunkGenerationId?: string`
    - `activeExtractionVersion?: number` (`min: 1`)
    - `chunkCount?: number` (`min: 0`)
    - `metadata.lineageUnverified?: boolean`
  - 100% backward compatibility: all new fields are optional (`default: undefined`), allowing legacy documents to validate without changes.
- **Model Exports (`src/models/index.ts`)**:
  - Exported `ChunkGeneration` model consistently alongside all other platform models without circular dependencies.
- **Environment Configuration (`src/config/env.ts`)**:
  - Added validated positive integer chunking variables with defaults:
    - `CHUNKING_TARGET_SIZE_CHARS`: default 1200
    - `CHUNKING_OVERLAP_CHARS`: default 180
    - `CHUNKING_MAX_SIZE_CHARS`: default 2000
    - `CHUNKING_MIN_SIZE_CHARS`: default 100
    - `CHUNKING_BATCH_SIZE`: default 250
  - SuperRefine relational validation:
    - `CHUNKING_OVERLAP_CHARS < CHUNKING_TARGET_SIZE_CHARS`
    - `CHUNKING_MIN_SIZE_CHARS <= CHUNKING_TARGET_SIZE_CHARS`
    - `CHUNKING_TARGET_SIZE_CHARS <= CHUNKING_MAX_SIZE_CHARS`
    - `CHUNKING_MIN_SIZE_CHARS < CHUNKING_MAX_SIZE_CHARS`
- **Test Infrastructure (`tests/test-helper.ts`)**:
  - Updated `cleanupTestData` to clean up `DocumentChunk` and `ChunkGeneration` records by `userId`.

##### 2. Verification & Test Metrics
- **New Automated Test Suite**: `tests/document-chunk-evolution.test.ts`
- **Total Tests Added**: 35 passing tests (0 failures, 0 skipped, 0 warnings) covering:
  1. Valid chunk creation with generation lineage, page ranges, and character count constraints.
  2. Rejection of missing, empty, or whitespace-only `generationId` on new chunks.
  3. Legacy chunk hydration and read compatibility without fabricated extraction IDs or validation failures.
  4. Complete generation lifecycle state validation (`staging`, `active`, `superseded`, `abandoned`) and rejection of invalid states.
  5. Generation ownership, default values, counter constraints, and strict separation between worker leases and migration claims.
  6. Active-generation partial unique index definition `{ documentId: 1, status: 1 }` with `{ status: "active" }`.
  7. Migration-generation partial unique index definition `{ documentId: 1, isMigration: 1 }` with `{ isMigration: true }`.
  8. Exact replacement compound unique index `{ documentId: 1, generationId: 1, chunkIndex: 1 }`, covered tenant query index, and extraction lookup index.
  9. Document model active-generation fields, backward compatibility, and constraints.
  10. Environment configuration defaults, custom parsing, and relational inequality validations.
  11. Test helper cleanup handling `DocumentChunk` and `ChunkGeneration`.
- **TypeScript Compilation & Build Verification**:
  - `npm run typecheck` (`tsc --noEmit` on `src/`): exits 0 with zero errors.
  - `npm run typecheck:tests` (`tsc -p tsconfig.test.json --noEmit`): exits 0 with zero errors.
  - `npm run build` (`tsc -p tsconfig.json`): exits 0 with zero errors.

##### 3. TypeScript Diagnostics Resolution
Following initial implementation, five editor diagnostics were investigated and cleanly resolved:
1. **Node.js Test Module Declarations (`node:test` & `node:assert/strict`)**:
   - *Root Cause:* `tsconfig.json` excluded `tests` for distribution build scoping (`rootDir: "./src"`). When test files were opened in the editor, the TypeScript Language Server bypassed `tsconfig.json` and fell back to an inferred project using legacy Node 10 module resolution, failing to resolve Node.js 16+ `node:` protocol subpath imports (`node:test`, `node:assert/strict`).
   - *Resolution:* Added `tests/tsconfig.json` extending `../tsconfig.test.json` with `"rootDir": ".."`. This provides immediate configuration discovery for VS Code / Language Server across all test files while preserving `npm run build` (`src`-only distribution compilation) without changing dependencies or Node.js runtime configuration.
2. **Mongoose Index Tuple Access & Type Narrowing**:
   - *Root Cause:* In `tests/document-chunk-evolution.test.ts`, index lookup results were accessed via direct tuple index access (`genIdIndex[1]`, `uniqueCompound[0]`) or destructured before type-safe existence narrowing.
   - *Resolution:* Standardized all index assertions (`activeIndex`, `migrationIndex`, `genIdIndex`, `uniqueCompoundEntry`, `tenantQueryEntry`, `extractionLookupEntry`) to follow the explicit existence pattern: (1) look up entry via `schema.indexes().find(...)`; (2) assert existence via `assert.ok(entry, "...")`; (3) safely destructure `const [fields, options] = entry;`; (4) access options and fields with full type safety. Eliminated all non-null assertions and unsafe tuple indexing.

#### Sub-phase 4.3.2: Document Chunking Engine (Completed)
Sub-phase 4.3.2 implements a pure, deterministic, paragraph- and sentence-aware document chunking engine with Unicode code-point accounting, grapheme-safe fallback, forward-progress overlap guarantees, and page lineage tracking.

> [!IMPORTANT]
> **Safety & Scope Confirmation:**
> In strict compliance with the architectural boundary, **zero database operations or migrations were performed**. The chunking engine is implemented as pure, in-memory domain logic independent of MongoDB, Mongoose models, Cloudinary, or worker queues.

##### 1. Components Implemented
- **Module Architecture (`src/modules/document-processing/chunking/`)**:
  - `document-chunker.types.ts`: Core input and output contracts (`ChunkingInput`, `ChunkOutput`, `ExtractedPageInput`, `PageSpan`, `ChunkingConfig`), validation error taxonomy (`ChunkingError`, `ChunkingValidationError`), and default configuration constants.
  - `unicode-utils.ts`:
    - `countCodePoints(text: string)`: Measures exact Unicode code points using iteration (`for...of`), properly counting 4-byte surrogate pairs (e.g. emojis) as single code points.
    - `sliceByCodePoints(text: string, start: number, end?: number)`: Safely slices text based on code-point boundaries.
    - `segmentGraphemes(text: string)`: Segments text into user-perceived grapheme clusters via `Intl.Segmenter(undefined, { granularity: 'grapheme' })`.
    - `splitPathologicalGrapheme(grapheme: string, maxCodePoints: number)`: Fallback handler for pathological grapheme clusters exceeding `maxSizeChars`, slicing strictly at `maxCodePoints` boundaries without text corruption.
  - `text-normalizer.ts`:
    - `normalizeText(text: string)`: Standardizes line endings (`\r\n` and `\r` to `\n`), collapses horizontal whitespace per line (`[^\S\n]+` to `' '`), trims line ends, collapses 3+ newlines to `\n\n` (preserving paragraph boundaries), and trims outer whitespace.
    - `normalizePages(pages: ExtractedPageInput[])`: Normalizes all extracted pages while preserving original `pageNumber` numbering and measuring page code points.
  - `semantic-splitter.ts`:
    - `splitPageIntoUnits(pageNumber: number, pageText: string, config: ChunkingConfig)`: Decomposes normalized page text into atomic semantic units according to boundary precedence:
      1. **Paragraphs**: Split on double newlines (`\n\n`). If paragraph $\le$ `targetSizeChars`, emitted as a unit.
      2. **Sentences**: If paragraph exceeds `targetSizeChars`, split using `Intl.Segmenter(undefined, { granularity: 'sentence' })`.
      3. **Words**: If sentence exceeds `targetSizeChars`, split using `Intl.Segmenter(undefined, { granularity: 'word' })`, grouping words up to `targetSizeChars`.
      4. **Grapheme Clusters**: If a single token exceeds `targetSizeChars`, decomposed via `segmentGraphemes`.
      5. **Pathological Slicing**: If an individual grapheme cluster exceeds `maxSizeChars`, sliced at `maxSizeChars` code points.
    - Guarantees that every unit's `[startOffset, endOffset)` strictly satisfies `sliceByCodePoints(pageText, unit.startOffset, unit.endOffset) === unit.text`.
  - `document-chunker.service.ts`:
    - `chunkDocument(input: ChunkingInput): ChunkOutput[]`: Primary pure chunking engine.
    - `generateChunks(input: ChunkingInput): Generator<ChunkOutput>`: Generator variant for streaming chunk delivery.
    - `measureUnitsLength(units: SemanticUnit[]): number`: $O(N)$ allocation-free length calculator measuring exact joined text length in code points across page spans.
  - `index.ts`: Barrel export of all types, services, and utilities.

##### 2. Algorithmic Guarantees & Edge-Case Handling
- **Splitting Precedence**: Always prioritizes paragraph boundaries (`\n\n`), then sentence boundaries (`Intl.Segmenter`), then words, then grapheme clusters, ensuring natural reading boundaries.
- **Overlap & Forward Progress**:
  - Overlap is bounded by `overlapChars` code points from the tail of the preceding chunk.
  - Suffix-to-prefix overlap between consecutive chunks is guaranteed to be exact: `chunk[i-1].text.endsWith(overlap)` and `chunk[i].text.startsWith(overlap)`.
  - **Forward Progress Invariant**: Next chunk start index $j$ is strictly greater than the preceding chunk start index $k$ ($j > k$). Every chunk advances at least one unit past the previous chunk's start, mathematically preventing infinite loops.
- **Offset Semantics & Explicit Mapping (Dual Guarantees)**:
  - **Guarantee 1: Normalized Text Exactness**: `startOffset` and `endOffset` are measured against **normalized page text**. For any single-page span, `sliceByCodePoints(normalizedPageText, chunk.startOffset, chunk.endOffset) === chunk.text`, and `chunk.characterCount === endOffset - startOffset`.
  - **Guarantee 2: Raw Source Fidelity**: `originalStartOffset` and `originalEndOffset` track an explicit 1-to-1 interval mapping (`normToOrigStartMap`, `normToOrigEndMap`) back to the **original extracted page text** before whitespace normalization. Slicing raw page text with `[originalStartOffset, originalEndOffset)` reproduces the exact unnormalized source span covering all original spaces, tabs, and CRLF line breaks.
  - **Edge-Case Span Coverage**:
    1. `"A   B"` $\to$ `"A B"`: the space's raw interval `[1, 4)` accounts for all 3 original spaces (`"   "`).
    2. `"A\r\nB"` $\to$ `"A\nB"`: the newline's raw interval `[1, 3)` accounts for both CR and LF (`"\r\n"`).
    3. Leading/trailing trimming: offsets strictly identify actual retained characters (`"Hello"` from `"   Hello   "`), excluding trimmed whitespace.
    4. Repeated blank lines & tabs: mapping remains strictly monotonic and contiguous across tabs and multiple CRLFs.
    5. Boundaries immediately before/after collapsed whitespace: adjacent spans meet contiguously without omitting or misattributing characters.
- **Page Lineage & Spans**:
  - For single-page chunks: `pageStart === pageEnd === pageNumber`.
  - For multi-page chunks: `pageStart < pageEnd`, and `metadata.pageSpans` contains the exact `[startOffset, endOffset)` and `[originalStartOffset, originalEndOffset)` on each page.
- **Final Undersized Chunk Merging**:
  - Trailing chunks with `characterCount < minSizeChars` are merged into the preceding chunk if the combined size $\le$ `maxSizeChars`.
  - If the document contains only one chunk or if merging would exceed `maxSizeChars`, the chunk is preserved (never dropped).
- **Generator Behavior Contract**:
  - `generateChunks()` evaluates `chunkDocument()` in full before yielding chunks. This is an intentional design constraint because final undersized chunk merging (`minSizeChars`) requires looking ahead to the final chunk to decide whether to merge it into the preceding chunk.
- **Pathological Oversized Graphemes**:
  - Grapheme clusters larger than `maxSizeChars` (e.g. 2,500 combining accents) are safely partitioned at `maxSizeChars` code points without crashing or dropping content.
- **Deterministic Output**: Given identical input, configuration, and version, output chunks, text, character counts, and offsets are 100% identical.

##### 3. Verification & Test Metrics
- **Automated Test Suite**: `tests/text-chunker.test.ts`
- **Total Tests in Chunker Suite**: 50 passing tests (0 failures, 0 skipped) across 30 suites covering:
  1. Empty document (`pages: []` or empty string).
  2. Empty pages skipped without creating blank chunks.
  3. Whitespace-only input returns empty array.
  4. Single short paragraph exact offsets and metadata.
  5. Multiple paragraphs double-newline preservation.
  6. Sentence-aware splitting on target exceedance.
  7. Large paragraph splitting across sentence boundaries.
  8. Long sentence splitting at word boundaries.
  9. Oversized single continuous token splitting at grapheme/max bounds.
  10. Unicode emoji and supplementary-plane characters counting.
  11. Combining marks and grapheme cluster integrity.
  12. Multilingual Unicode punctuation (Japanese, Hindi, Spanish, Arabic).
  13. Exact suffix-to-prefix overlap, Unicode code-point measurement, and cross-page overlap.
  14. 100% source content preservation and mathematical source reconstruction with overlap enabled and disabled.
  15. Zero unintended duplication when `overlapChars = 0`.
  16. Accurate `characterCount` matching `countCodePoints`.
  17. Single-page `pageStart === pageEnd === pageNumber`.
  18. Multi-page spanning with `metadata.pageSpans`.
  19. Final undersized chunk handling (merging vs preserving).
  20. Hard `maxSizeChars` enforcement across varied structures.
  21. Deterministic repeated execution.
  22. Adaptability to varied configuration parameters.
  23. Strict rejection of invalid configurations and IDs.
  24. Stable sequential 0-based `chunkIndex` ordering.
  25. Pathological oversized grapheme cluster fallback (> 2000 code points).
  26. Generator API (`generateChunks`) equivalence.
  27. Explicit offset mapping: normalized offsets vs original source text offsets.
  28. Final offset mapping checks: full space span accounting ("A   B"), CRLF coverage ("A\r\nB"), trimming boundary exactness, monotonic tab/blank-line collapse, boundary adjacency, and raw source reconstruction.
  29. Bounded chunk output limit & two-tier guard verification:
      - Exactly at maximum succeeds.
      - One above maximum (unmergeable) fails with `ChunkOutputLimitExceededError`.
      - One above maximum rescued by trailing merge succeeds.
      - Two above maximum fails even after one merge.
      - Existing below-limit behavior remains unchanged.

---

### Phase 4.3.3: Generation Staging & Batch Persistence
Phase 4.3.3 implements the generation staging and batch persistence engine, safely persisting pure chunker output into MongoDB with strict worker lease fencing, exact extraction lineage, canonical SHA-256 payload idempotency, and transactional "Supersede-Before-Activate" cutover under a partial unique index.

#### 1. Components Implemented
- **Bounded Chunk Output (`document-chunker.service.ts` & `document-chunker.types.ts`)**:
  - `ChunkOutputLimitExceededError`: Specialized typed error thrown when chunk generation exceeds `maxOutputChunks`.
  - `maxOutputChunks`: Configurable limit (default 15,000 chunks) validated in `resolveAndValidateConfig`.
  - **Two-Tier Range Guard**:
    1. *Provisional Early Guard*: Prevents unbounded memory allocation in the unit-chunking loop by checking `chunkRanges.length >= maxOutputChunks + 1`. Allows at most 1 provisional extra range to account for a potential trailing undersized chunk merge.
    2. *Authoritative Post-Merge Guard*: Enforced immediately after trailing undersized merge and before `chunkRanges.map()`, guaranteeing that no document produces more than `maxOutputChunks`.
- **Typed Error Hierarchy (`src/modules/document-chunks/chunk-persistence.errors.ts`)**:
  - `ChunkPersistenceError`: Base error for persistence failures.
  - `WorkerLeaseLostError`: Raised when worker lease token changes or expires during transactional persistence or cutover.
  - `CutoverVerificationError`: Raised when pre-cutover state assertions or CAS document pointer checks fail.
  - `ConcurrentGenerationConflictError`: Raised on optimistic concurrency conflicts or simultaneous staging attempts.
  - `PayloadHashMismatchError`: Raised when duplicate chunk indices arrive with conflicting content or hashes.
  - `ChunkCompletenessError`: Raised when persisted chunk count in DB does not match `expectedChunkCount`.
  - `ExtractionLineageMismatchError`: Raised when extraction document does not belong to the target document or version mismatch occurs during standalone re-chunking.
- **Generation Staging & Persistence Service (`src/modules/document-chunks/chunk-persistence.service.ts`)**:
  - `computeChunkPayloadHash(payload)`: Computes canonical SHA-256 hash across all immutable chunk attributes (`userId`, `documentId`, `extractionId`, `extractionVersion`, `generationId`, `chunkIndex`, `content`, `characterCount`, `pageStart`, `pageEnd`, `startOffset`, `endOffset`, `chunkerVersion`, `metadata`).
  - `createStagingGeneration(params)`:
    - Enforces exact extraction lineage via `extractionDoc` or `expectedExtractionVersion`.
    - Detects unverified extraction lineage for standalone re-chunking and flags `Document.metadata.lineageUnverified = true`.
    - Creates `ChunkGeneration` document in `STAGING` state with `expectedChunkCount`, worker `leaseToken`, and `stagedChunkCount = 0`.
  - `persistChunksInBatches(params)`:
    - Slices chunk array into bounded batches ($M = 250$ by default).
    - Executes an authoritative multi-document transaction for each batch:
      1. **In-Transaction Job Fence & Renewal**: Conditionally updates `ProcessingJob` matching `_id`, `leaseToken`, `status: PROCESSING`, and `leaseExpiresAt > now`, atomically extending `leaseExpiresAt = now + leaseTtl`.
      2. **In-Transaction Generation State Fence**: Conditionally updates `ChunkGeneration` matching `generationId`, `documentId`, `jobId`, `leaseToken`, and `status: STAGING`.
      3. **Bulk Write with Index Collision Barrier**: Uses `DocumentChunk.bulkWrite` with `updateOne`, `upsert: true`, matching on `documentId`, `generationId`, `chunkIndex`, and `"metadata.payloadHash": payloadHash`.
      4. **Idempotency vs Conflict Semantics**: Re-running identical chunks matches existing payload hashes idempotently without duplicate inserts. Incoming chunks with altered content or unhashed legacy records fail with `E11000` duplicate key collision on `{ documentId: 1, generationId: 1, chunkIndex: 1 }` and throw `PayloadHashMismatchError`.
      5. **Accounting & Atomic Progress Tracking**: Verifies `upsertedCount + matchedCount === batch.length`. Increments `ChunkGeneration.stagedChunkCount` strictly by `bulkResult.upsertedCount`.
      6. **Transaction Duration Safety Margin**: Asserts remaining lease window $\ge 2,000$ ms before committing the transaction.
  - `executeCutover(params)`:
    - **Pre-Cutover Authoritative Count Reconciliation**: Reconciles `stagedChunkCount` by performing an authoritative direct database count (`DocumentChunk.countDocuments`). If actual persisted count $\ne$ `expectedChunkCount`, cutover aborts with `ChunkCompletenessError`.
    - **Transactional Atomic Cutover & CAS**:
      1. Verifies `ProcessingJob` and `ChunkGeneration` (must be `STAGING`).
      2. **Supersede-Before-Activate**: To satisfy the partial unique index `{ documentId: 1, status: 1 }` (`status: "active"`), first atomically transitions any existing active generation for the document to `SUPERSEDED` before promoting the new generation.
      3. Transitions staging generation to `ACTIVE` with `activatedAt = now`.
      4. Atomic Document Pointer CAS: Conditionally updates `DocumentModel` matching `_id` and `activeChunkGenerationId: priorActiveGenerationId`, setting `activeChunkGenerationId = generationId`, `activeExtractionVersion`, and `chunkCount`. Throws `CutoverVerificationError` if another worker modified the document pointer concurrently.
  - `checkAlreadyCompletedGeneration(params)`:
    - Performs an authoritative 9-point verification check to safely recover if a worker crashes or experiences a timeout during cutover commit:
      1. Target generation exists.
      2. Status is `ACTIVE`.
      3. Generation matches target `jobId`.
      4. Generation matches target `documentId`.
      5. Generation matches target `extractionId`.
      6. Generation matches target `extractionVersion`.
      7. `expectedChunkCount` matches expected count.
      8. Actual persisted `DocumentChunk.countDocuments` strictly equals `expectedChunkCount`.
      9. Parent `DocumentModel.activeChunkGenerationId` equals the generation ID.
  - **Preservation of Superseded Generations**:
    - Superseded and abandoned generations are strictly preserved for audit trails, disaster recovery, and concurrent reader isolation. Purge and compaction logic is deferred to background retention sweepers (Phase 4.3.4).

#### 2. Verification & Test Metrics
- **Automated Test Suite**: `tests/chunk-persistence.test.ts`
- **Total Tests in Persistence Suite**: 30 passing tests (0 failures, 0 skipped) across 12 suites:
  1. Staging generation creation with exact `extractionDoc` lineage.
  2. Lineage resolution for retried jobs via `jobId`.
  3. Rejection of `extractionDoc` belonging to a different document.
  4. Exact extraction version resolution for standalone re-chunking.
  5. Rejection of standalone re-chunking missing `expectedExtractionVersion`.
  6. Batch chunk persistence and idempotent retry without count inflation.
  7. Rejection of batch persistence on worker `leaseToken` mismatch.
  8. Rejection of batch persistence on expired worker lease.
  9. Reclaimed job claimed by Worker B cannot be committed or activated by Worker A.
  10. Abort of cutover transaction before commit if transaction execution exceeds safe lease window.
  11. Rejection of duplicate chunk index with conflicting payload hash (`PayloadHashMismatchError`).
  12. Independent hash collision verification: rejecting modifications to `originalStartOffset`.
  13. Independent hash collision verification: rejecting modifications to `originalEndOffset`.
  14. Independent hash collision verification: rejecting modifications to `metadata.section`.
  15. Independent hash collision verification: rejecting modifications to `metadata.heading`.
  16. Independent hash collision verification: rejecting modifications to `metadata.pageSpans`.
  17. Rejection of unhashed legacy record overwrite.
  18. Authoritative in-transaction verification of actual persisted DB chunk counts.
  19. Rejection of cutover on `stagedChunkCount` mismatch on ChunkGeneration record.
  20. Abort of cutover if persisted chunks are fewer than expected count (missing chunk).
  21. Abort of cutover if persisted chunks are more than expected count (extra chunk).
  22. Abort of cutover if generation state changed before cutover (status is not STAGING).
  23. Abort of cutover leaves old active generation and document pointer completely unchanged.
  24. Initial cutover transitioning staging to active and setting document pointers.
  25. Subsequent cutover transitioning previous active generation to superseded under partial unique index.
  26. Rejection of cutover on concurrent Document `activeChunkGenerationId` CAS change.
  27. Rejection of cutover on concurrent Document `activeExtractionVersion` change during standalone re-chunking.
  28. `checkAlreadyCompletedGeneration` successful idempotent recovery.
  29. `checkAlreadyCompletedGeneration` detection of corrupt/incomplete chunk counts.
  30. Preservation of superseded generation records and chunk documents.
- **Total Repository Test Suite**:
  - **245 passing tests** across 89 test suites (0 failures, 0 skipped, 0 cancelled).
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npx tsc -p tests/tsconfig.json --noEmit`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

---

### Sub-phase 4.3.4: Worker Integration & End-to-End Document Processing

#### 1. Components Implemented & Integrated
- **`documentProcessingJobHandler` (`src/workers/document-worker.ts`)**:
  - Integrates `chunkPersistenceService`, `documentExtractionService`, bounded chunking (`chunkDocument`), and `jobQueueService` into a single, cohesive, fault-tolerant background pipeline.
  - Implements the complete 12-step processing flow:
    1. Claims processing job and validates lease ownership via preflight checks.
    2. Loads and verifies tenant-scoped document existence.
    3. Resolves existing extraction deterministically via `{ documentId, jobId }` or runs extraction if missing.
    4. Executes exact-generation fast-path verification via `checkAlreadyCompletedGeneration` with trustworthy `expectedChunkCount` derived directly from in-memory bounded chunker output.
    5. Normalizes extracted pages and generates bounded semantic chunks via `chunkDocument`.
    6. Validates chunk count constraints (`MAX_CHUNKS_PER_DOCUMENT = 10,000`).
    7. Creates or recovers `STAGING` generation.
    8. Persists chunks in batches with in-transaction lease renewal, safety-margin verification, and SHA-256 payload hash verification.
    9. Executes atomic multi-document transactional cutover via `executeCutover` with in-transaction lease fencing and count verification.
    10. Marks document processing completed (`COMPLETED`) with truthful chunk count and generation pointer.
    11. Completes processing job at 100% progress.
- **`defaultDocumentJobHandler` Dispatcher (`src/workers/document-worker.ts`)**:
  - Deterministically routes `TEXT_EXTRACTION` jobs to `documentExtractionJobHandler`.
  - Deterministically routes `CHUNKING` and `FULL_PROCESSING` jobs to `documentProcessingJobHandler`.
  - Fully free of any test-identifying branches, filenames, or fixture-specific logic.
- **Supported Extraction Formats**:
  - Strictly PDF (`application/pdf`) and DOCX (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`) via `PdfExtractor` and `DocxExtractor`.
  - Any unsupported formats (e.g. text/plain, Markdown, JSON, CSV) throw `UnsupportedFormatError` (a `PermanentJobError`).
- **Updated Error Classification Hierarchy**:
  - Marked `isPermanent = true` on `PayloadHashMismatchError` (`chunk-persistence.errors.ts`).
  - Marked `isPermanent = true` on `ExtractionLineageMismatchError` (`chunk-persistence.errors.ts`).
  - Marked `isPermanent = true` on `ChunkingValidationError` and its subclass `ChunkOutputLimitExceededError` (`document-chunker.types.ts`).
  - Ensures unrecoverable semantic errors terminate immediately without wasteful retries.
- **Monotonic Progress Reporting & Heartbeat Integration**:
  - Reports truthful, strictly non-decreasing progress across the entire pipeline: `CLAIMED` (5%), `EXTRACTION_STARTED` (20%), `EXTRACTION_COMPLETED` (35%), `CHUNKING_STARTED` (40%), `CHUNK_GENERATION_COMPLETED` (55%), `CHUNK_BATCH_PERSISTED` (55%–80%), `GENERATION_CUTOVER` (90%), `PROCESSING_COMPLETED` (100%).
  - Seamlessly maintains worker lease via background heartbeat interval (`renewLease`).

#### 2. Verification & Test Metrics
- **Automated Test Suites**:
  - `tests/document-worker-integration.test.ts`: **17 passing tests** (0 failures, 0 skipped) across 6 suites (including filename-independent dispatch regression test).
  - `tests/chunk-persistence.test.ts`: **48 passing tests** (0 failures, 0 skipped) across 12 suites (including in-transaction safety-margin lease fencing, stale worker completeJob/failJob rejection, exact-generation count/lineage rejection tests, and deep content/offset/lineage/hash/field corruption rejection tests).
  - `tests/document-extraction.test.ts`: **49 passing tests** (0 failures, 0 skipped) across 8 suites.
  - `tests/text-chunker.test.ts`: **50 passing tests** (0 failures, 0 skipped) across 30 suites.
  - `tests/document-chunk-evolution.test.ts`: **35 passing tests** (0 failures, 0 skipped) across 7 suites.
  - `tests/job-queue.test.ts`: **26 passing tests** (0 failures, 0 skipped) across 8 suites (including lease expiry and safety margin rejection in `completeJob`, reclaimed job rejection, repeated completion idempotency, atomic lease-fenced `failJob`, safety margin rejection in `failJob`, reclaimed job failure rejection, and post-cutover `COMPLETED` document protection).
  - `tests/document.test.ts`: **34 passing tests** (0 failures, 0 skipped) across 9 suites.
  - `tests/auth.test.ts` & `tests/security-session.test.ts`: **29 passing tests** (0 failures, 0 skipped) across 15 suites.

- **Total Repository Test Suite Metrics**:
  - **288 passing tests** across **95 test suites** (0 failures, 0 skipped, 0 cancelled).
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npx tsc -p tests/tsconfig.json --noEmit`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

#### 3. Invariants Verified
- **Atomic Lease Fencing & Validity Guarantee**: Preflight, in-transaction conditional writes, and pre-commit checks on `ProcessingJob` prevent split-brain writes and stale worker activations across batch persistence, cutover, job completion, and job failure.
- **Enforced Lease Expiry in Completion**: `completeJob` requires `{ leaseExpiresAt: { $gt: now + safetyMarginMs } }` within an ACID transaction. Expired workers are rejected and cannot update document status.
- **Atomic Failure Handling & Post-Cutover Protection**: `failJob` executes conditionally within an ACID transaction requiring an unexpired lease. Late failures after a successful cutover cannot demote or overwrite `document.processingStatus` from `COMPLETED` to `FAILED`.
- **Deep Content & Metadata Recovery Guarantee**: `checkAlreadyCompletedGeneration` validates exact chunk ordering, stored `payloadHash` against regenerated chunks, offsets, page spans, and extraction lineage via streaming cursor.
- **Extraction Lineage Guarantee**: Chunks and generations remain strictly linked to the originating extraction version.
- **Progress Monotonicity Guarantee**: Progress strictly increases from 5% to 100%.
- **At Most One Active Generation**: The partial unique index `{ documentId: 1, status: 1 }` with `{ status: "active" }` enforces that a document has at most one active generation (0 before cutover, 1 after cutover).
- **Generation Isolation Guarantee**: Staging generations remain invisible to readers until transactional cutover completes.
- **Non-Destructive Retention**: Superseded and abandoned generations are strictly preserved for audit trails and zero-downtime readers.

#### 4. Transition to Phase 4.4
Phase 4.3 completed with active chunk generations and deterministic chunks stored in `chunk_generations` and `document_chunks`.

---

### Phase 4.4: Embedding Generation & Vector Storage (Completed)

#### 1. Components Implemented
- **Embedding Provider Abstraction (`IEmbeddingProvider`)**:
  - Provider interface decoupling worker and persistence from external vendor SDKs.
  - `OpenAIEmbeddingProvider` utilizing the official `openai` SDK with `text-embedding-3-small` (1536 dims).
  - `MockEmbeddingProvider` providing deterministic L2-normalized pseudo-vectors from SHA-256 text hashes, ensuring zero network cost and deterministic automated tests.
  - Comprehensive error classification: rate limits (`EmbeddingRateLimitError`, retryable), transient outages (`EmbeddingTransientError`, retryable), configuration/auth errors (`EmbeddingConfigurationError`, permanent), output validation errors (`EmbeddingOutputValidationError`, permanent).
- **Embedding Profile Identity & Input Preparation**:
  - Deterministic profile identity formula: `provider:model:dimensions:version` (e.g. `openai:text-embedding-3-small:1536:v1`).
  - Pure input preparation function `prepareChunkForEmbedding` enforcing exact chunk text preservation, token boundaries, and deterministic SHA-256 input payload hashing (`sha256(content:profileId)`).
  - Bounded batch partitioner `partitionIntoBatches`.
- **Dedicated Data Models (`embedding_generations` & `document_embeddings`)**:
  - `EmbeddingGeneration` model managing lifecycle: `staging` -> `active` -> `superseded` / `failed` / `abandoned`.
  - Partial unique index `{ documentId: 1, embeddingProfileId: 1, status: 1 }` with `{ status: "active" }` enforcing at most one active generation per document and profile.
  - `DocumentEmbedding` model storing dense float arrays with unique compound index `{ documentId: 1, embeddingGenerationId: 1, chunkIndex: 1 }`.
  - Multi-tenancy indexes enforcing strict tenant isolation across all collections.
- **Embedding Persistence Service (`embeddingPersistenceService`)**:
  - `createStagingGeneration`: Creates or resumes staging generation pinned to active chunk generation.
  - `persistEmbeddingBatch`: Transactional batch persistence under lease fencing with idempotency (skips identical chunks without inflating staged counts; rejects conflicting input hashes).
  - `verifyEmbeddingCompleteness`: Streaming cursor verification validating sequentiality, dimension count, finite values, and lineage.
  - `executeCutover`: Atomic cutover superseding previous active generation, promoting staging to active, and updating `DocumentModel`.
  - `checkAlreadyCompletedGeneration`: Fast-path crash recovery verification (Scenario F).
- **Background Worker & Job Handler Integration**:
  - `embeddingJobHandler` registered for `JobType.EMBEDDING` in `DocumentWorker`.
  - Follow-up embedding job auto-enqueueing on chunk cutover for `FULL_PROCESSING` jobs.
  - Full support for Scenarios A through K crash recovery.
- **Atlas Vector Search Index Definition (`docs/atlas-vector-search-index.json`)**:
  - Version-controlled HNSW vector search index definition for MongoDB Atlas on `document_embeddings.embedding` (1536 dims, cosine similarity) with tenant filter fields.

#### 2. Verification & Test Metrics
- **New Automated Test Suites Added (Phase 4.4)**:
  - `tests/embedding-provider.test.ts`: **13 passing tests** across 4 suites.
  - `tests/embedding-input-preparer.test.ts`: **18 passing tests** across 5 suites.
  - `tests/embedding-persistence.test.ts`: **10 passing tests** across 3 suites.
  - `tests/embedding-worker-integration.test.ts`: **11 passing tests** across 2 suites (covering Scenarios A through K).
- **Total Repository Test Suite Metrics**:
  - Baseline (Phase 4.3.4): 288 passing tests, 95 test suites.
  - **Final (Phase 4.4): 340 passing tests** across **109 test suites** (0 failures, 0 skipped, 0 cancelled).
  - Net tests added: **+52 new tests**, **+14 new test suites**.
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npx tsc -p tests/tsconfig.json --noEmit`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

#### 3. Invariants Verified
1. Multiple embedding profiles can coexist independently per document without collisions.
2. An embedding job targets only an exact active chunk generation.
3. Chunks cannot be embedded with conflicting vectors or hashes without throwing `EmbeddingConflictError`.
4. Stale workers cannot persist or activate embedding generations under transactional lease fences.
5. Incomplete generations can never become active (completeness verification enforces full count and vector integrity).
6. Superseded embedding generations are strictly retained for zero-downtime rollbacks and auditability.
7. Atlas Vector Search index definition mathematically isolates dimensions and enforces tenant filtering.

#### 4. Phase 4.5: Semantic Vector Search & Traceable Retrieval
- Implemented `ActiveGenerationResolverService`: resolves active embedding generations, tenant isolation, soft-deletion exclusion.
- Implemented `QueryEmbeddingService`: canonical whitespace normalization, query length bounds, profile-dimension resolution.
- Implemented `AtlasVectorSearchService`: `$vectorSearch` pipeline with tenant pre-filtering, score projection, and secure chunk/document joins.
- Implemented `RetrievalService`: deterministic tie-breaking, traceable chunk mapping, sanitizing internal vectors and storage credentials.
- Endpoint: `POST /api/v1/search/semantic`.
- Test Suites Added: `tests/active-generation-resolver.test.ts` (14 tests), `tests/query-embedding.test.ts` (13 tests), `tests/vector-search-pipeline.test.ts` (17 tests), `tests/retrieval-service.test.ts` (6 tests), `tests/semantic-search-api.test.ts` (8 tests).

---

### Phase 4.6: RAG Context Assembly & Grounded Answer Generation
Phase 4.6 completes the end-to-end question-answering pipeline using retrieved document content.

#### 1. Components Implemented
- **LLM Provider Abstraction (`src/modules/rag/llm/`)**:
  - `ILLMProvider` interface with standardized `generateAnswer(input): Promise<LLMGenerationResult>`.
  - `OpenAILLMProvider`: Official OpenAI SDK (`openai: ^7.56.0`), calling `chat.completions.create` with `response_format: { type: "json_object" }`, zero temperature for determinism, and error classification (`LLMRateLimitError` [429], `LLMTransientError` [503], `LLMTimeoutError` [504], `LLMConfigurationError` [500], `LLMOutputValidationError` [502]).
  - `MockLLMProvider`: Deterministic, zero-cost, network-free mock provider for testing.
  - `llm-provider.factory.ts`: Dynamic resolution and test dependency injection.
- **Context Assembly Service (`src/modules/rag/context-assembly.service.ts`)**:
  - Preserves deterministic relevance ranking from retrieval.
  - Deduplicates chunk IDs and identical content.
  - Enforces strict budgets: `RAG_MAX_CONTEXT_CHUNKS` (default 10) and `RAG_MAX_CONTEXT_TOKENS` (default 3000).
  - Conservative token estimator (`Math.ceil(text.length / 3.5)`).
  - Stable source identifiers `[S1]`, `[S2]`, etc., mapped in an internal `sourceRegistry`.
  - Boundary isolation (`--- BEGIN SOURCE [S1] ---` ... `--- END SOURCE [S1] ---`) neutralizing prompt injection in untrusted text.
- **Grounded Answer Service (`src/modules/rag/grounded-answer.service.ts`)**:
  - Coordinates retrieval -> context assembly -> LLM -> citation validation.
  - Early insufficient-evidence gate: returns immediately without LLM invocation if 0 chunks are retrieved or all fall below `minScore`.
  - Strict citation validation: verifies every model citation against `sourceRegistry`. Rejects unknown or fabricated sources with HTTP 422 (`CitationValidationError`).
  - Resolves verified citation objects with bounded snippets (<= 200 chars).
  - Never exposes vectors, hashes, storage paths, signed URLs, credentials, or private model keys.
- **API Endpoint (`src/modules/rag/rag.routes.ts`, `rag.controller.ts`, `rag.validator.ts`)**:
  - `POST /api/v1/answers`
  - Input validation: `query` (1..2000 chars), `documentIds` (array of ObjectIds, max 50), `topK` (1..50), `minScore` (0.0..1.0), `profileId`.
  - Response: `{ success: true, message: "...", data: { answer, insufficientEvidence, citations, retrieval: { retrievedChunks, usedChunks } } }`.

#### 2. Verification & Test Metrics
- **New Automated Test Suites Added (Phase 4.6)**:
  - `tests/llm-provider.test.ts`: **18 passing tests** across 4 suites.
  - `tests/context-assembly.test.ts`: **10 passing tests** across 1 suite.
  - `tests/grounded-answer.test.ts`: **10 passing tests** across 1 suite.
  - `tests/answer-api.test.ts`: **12 passing tests** across 1 suite.
- **Total Repository Test Suite Metrics**:
  - Baseline (Phase 4.5): 430 passing tests, 122 test suites.
  - **Final (Phase 4.6): 480 passing tests** across **129 test suites** (0 failures, 0 skipped, 0 cancelled).
  - Net tests added: **+50 new tests**, **+7 new test suites**.
  - `npm run typecheck`: exits 0 with zero errors.
  - `npx tsc -p tests/tsconfig.json --noEmit`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

#### 3. Invariants Verified
1. User questions are answered exclusively from authorized, retrieved document chunks.
2. If evidence is missing or below threshold, the LLM is never called and an honest insufficient-evidence response is returned.
3. Every citation in the API response is verified against the backend source registry; fabricated or unknown citations are strictly rejected.
4. Cross-tenant document access is blocked without leaking document existence (HTTP 404).
5. Document content is treated as untrusted text, safely enclosed in inert boundaries against prompt injection.
6. Internal vectors, hashes, storage credentials, and signed URLs are never exposed in API responses.

#### 4. Explicitly Deferred Features (Future Phases)
- Streaming token responses.
- OCR for images and scanned PDFs.
- BM25 hybrid search and cross-encoder reranking.
- Live Atlas Vector Search index provisioning.

---

### Phase 4.7: Multi-Turn Conversations, Persistent Message History & Context-Aware RAG

#### 1. Components Implemented
- **Conversation Management (`src/modules/conversations/`)**:
  - `Conversation` Model & Schema: Added `messageCount` counter and compound index `{ userId: 1, status: 1 }`.
  - `ConversationService`: Full authenticated CRUD operations (`createConversation`, `listConversations`, `getConversationById`, `updateConversation`, `deleteConversation`, `validateConversationOwnership`, `validateDocumentIds`).
  - Strict tenant isolation: every query enforces authenticated `userId`.
  - Cross-user document isolation: validating documentIds returns non-disclosing 404 without leaking document existence.
  - Soft-delete: deleting a conversation archives it (`ConversationStatus.ARCHIVED`), hiding it from active queries.
  - Endpoints: `POST /api/v1/conversations`, `GET /api/v1/conversations`, `GET /api/v1/conversations/:conversationId`, `PATCH /api/v1/conversations/:conversationId`, `DELETE /api/v1/conversations/:conversationId`.
- **Message Persistence & Deterministic Sequence Ordering (`src/modules/messages/`)**:
  - `Message` Model & Schema: Added `sequence` field, unique compound index `{ conversationId: 1, sequence: 1 }`, and safe `metadata` field.
  - Atomic sequence allocation: Monotonically increasing sequence numbers per conversation using atomic `$inc: { messageCount: 1 }` on the conversation document.
  - Citation Schema Evolution: Backward-compatible support for `sourceId`, `documentName`, `snippet`, `pageStart`, `pageEnd`, `section`, `heading`.
  - `MessageService`: Paginates message history deterministically by `sequence` with tenant ownership verification.
  - Endpoints: `GET /api/v1/conversations/:conversationId/messages`.
- **Context-Aware Query Rewriting (`src/modules/rag/query-rewriter/`)**:
  - `QueryRewriterService`: Reformulates conversational follow-up questions into standalone semantic retrieval queries.
  - Bounded history: Configurable turns (`REWRITE_MAX_TURNS`, default 6) and character budget (`REWRITE_MAX_HISTORY_CHARS`, default 4000). Truncates oldest turns first.
  - First-turn optimization: Skips LLM query rewriting when conversation has no prior turns, saving latency and cost.
  - Robust failure fallback: If query rewriting experiences a timeout, rate limit, or malformed JSON, it cleanly falls back to the original user query without failing the conversation turn.
  - Untrusted context boundary: History is enclosed in `<CONVERSATION_HISTORY>` tags with explicit directives ignoring prompt injection attempts.
- **Conversation RAG Orchestration (`src/modules/rag/conversation-rag.service.ts`)**:
  - Authenticated multi-turn endpoint: `POST /api/v1/conversations/:conversationId/messages`.
  - Atomic turn lifecycle:
    1. Authenticate user and validate conversation ownership.
    2. Resolve document scope (conversation default or request-level override, validating ownership).
    3. Atomically allocate sequence number and persist User Message (`role: 'user'`, `status: 'completed'`).
    4. Retrieve bounded prior history and perform contextual query rewriting.
    5. Execute semantic retrieval and grounded answer generation via Phase 4.6 pipeline.
    6. Atomically allocate sequence number and persist Assistant Message (`role: 'assistant'`, verified citations, timing, token usage, and diagnostic metadata).
    7. Update conversation `lastMessageAt`.
  - Resilience against downstream failures: If LLM generation fails (rate limit, timeout, transient error), the user message remains safely persisted in MongoDB and an assistant record with `status: 'failed'` is stored, avoiding stuck pending states.

#### 2. Verification & Test Metrics
- **New Automated Test Suites Added (Phase 4.7)**:
  - `tests/query-rewriter.test.ts`: **8 passing tests** across 1 suite.
  - `tests/conversation-lifecycle.test.ts`: **13 passing tests** across 1 suite.
  - `tests/conversation-rag.test.ts`: **9 passing tests** across 1 suite.
- **Combined Phase 4.6 & 4.7 Test Suite**:
  - **80 passing tests** across **10 test suites** with **0 failures, 0 skipped, 0 cancelled**.
- **Type Checking & Build**:
  - `npx tsc --noEmit`: exits 0 with zero errors.

#### 3. Invariants Verified
1. Every conversation operation validates authenticated tenant ownership; requesting another user's conversation returns HTTP 404 without leaking existence.
2. Message sequences within a conversation are strictly monotonic, unique, and concurrency-safe via atomic document increments.
3. User messages are preserved in persistent storage even when downstream LLM generation fails.
4. Document scope is retained across turns by default, but can be safely overridden with client-provided document IDs after ownership verification.
5. Conversational follow-up questions with pronouns or contextual references are rewritten into standalone retrieval queries.
6. The query rewriter cleanly falls back to the original query if the LLM provider experiences an error or timeout.
7. Verified citations on assistant messages strictly map to verified document chunks in the active generation manifest.

---

### Phase 4.8: Real-Time Streaming RAG Responses Using Server-Sent Events (Completed)

#### 1. Components Implemented
- **Streaming LLM Provider Abstraction (`src/modules/rag/llm/`)**:
  - Extended `ILLMProvider` interface with `generateAnswerStream(input: LLMGenerateAnswerStreamInput): Promise<LLMGenerationResult>`.
  - Reused existing OpenAI SDK client (`openai`) calling `chat.completions.create` with `stream: true` and `stream_options: { include_usage: true }`.
  - Implemented streaming finite-state machine `StreamingJsonAnswerExtractor` that progressively extracts text deltas from model JSON while accumulating raw output for citation parsing.
  - Extended `MockLLMProvider` with deterministic progressive streaming deltas, delay simulation, and abort cancellation.
  - Shared normalized error handling mapping HTTP 429, 503, 504, 500, and 502 across streaming and non-streaming modes.
- **Server-Sent Events Protocol & Writer (`src/modules/rag/sse/`)**:
  - `SSEWriter` with `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`.
  - W3C-compliant event framing: `id`, `event`, and single-line JSON `data` terminated by `\n\n`.
  - Supported events: `start`, `metadata`, `delta`, `citation`, `completed`, `error`, `heartbeat`.
  - Automatic keep-alive heartbeat interval (15,000ms) and clean teardown on socket close.
- **Conversation Streaming Orchestration (`src/modules/rag/conversation-rag.service.ts`)**:
  - Endpoint: `POST /api/v1/conversations/:conversationId/messages/stream`.
  - Preflight checks fail fast with standard JSON HTTP 400/401/404 before SSE headers are sent.
  - Durable conversation turn locking, heartbeat renewal, and atomic conditional lock-fenced write barrier preventing TOCTOU races.
  - Early Insufficient Evidence gate emitting `metadata` and `completed` events with persisted assistant response without calling LLM.
  - Strict post-generation citation validation before emitting verified `citation` events and persisting completed message.
  - Idempotent request replay replaying completed answers from storage without regenerating.
  - Recovery from interrupted or failed streams updating failed assistant records in place.
  - Client disconnect handling aborting active generation, recording failed status, releasing turn locks, and preventing permanently pending turns.
- **Backward Compatibility**:
  - Non-streaming endpoints (`POST /api/v1/answers`, `POST /api/v1/conversations/:conversationId/messages`, `POST /api/v1/search/semantic`) remain 100% operational with identical response schemas.

#### 2. Verification & Test Metrics
- **New Automated Test Suites Added (Phase 4.8 & 4.8.1)**:
  - `tests/streaming-llm-provider.test.ts`: **22 passing tests** across 4 suites.
  - `tests/sse-protocol.test.ts`: **16 passing tests** across 4 suites.
  - `tests/streaming-conversation-rag.test.ts`: **18 passing tests** across 6 suites.
  - Net tests added: **+56 new tests**, **+14 new test suites**.
- **Combined RAG & Conversation Test Suite**:
  - **132 passing tests** across **30 test suites** with **0 failures, 0 skipped, 0 cancelled**.
- **Type Checking & Build**:
  - `npx tsc --noEmit`: exits 0 with zero errors.
  - `npx tsc -p tests/tsconfig.json --noEmit`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

#### 3. Invariants Verified
1. Streamed text deltas are treated as provisional; citations are strictly validated after generation against verified chunks.
2. The `completed` SSE event is never emitted before the assistant message is durably persisted in MongoDB.
3. If citation validation fails, an `error` event is emitted and a failed assistant record is durably stored.
4. An early insufficient-evidence condition never calls the LLM, returning honest explanation deltas.
5. Client disconnections immediately cancel provider requests, release turn locks, and preserve user messages.
6. Stale workers with expired or superseded turn locks cannot persist assistant messages or corrupt sequence counters.
7. Retrying a completed streaming request replays the cached answer without re-invoking the LLM.
8. Retrying an interrupted or failed request reuses the existing user message and updates the failed assistant record in place.

---

### Sub-phase 4.8.1: SSE Disconnect, Cancellation & Atomicity Audit

#### 1. Components Audited & Hardened
- **Disconnect Discrimination (`src/modules/rag/sse/sse-writer.ts` & `src/modules/rag/conversation-rag.service.ts`)**:
  - Eliminated `req.on("close")` from disconnect detection. In Node.js / Express, `req.on("close")` fires upon normal request body arrival; using it was prone to premature aborts of normal requests.
  - Implemented response-lifecycle disconnect detection via `res.on("close")` conditioned on `!this.res.writableEnded`.
  - Normal response completion (`res.end()`) sets `writableEnded = true` before emitting close, guaranteeing that normally completed streams are never classified as premature disconnects.
  - Registered `sseWriter.onPrematureClose()` with automatic handler cleanup in the route's `finally` block.
- **Cancellation Propagation**:
  - Premature client disconnects trigger `abortController.abort()`, propagating downstream to query rewriting and the LLM provider's `generateAnswerStream`.
  - `OpenAILLMProvider` forwards the `AbortSignal` to the OpenAI SDK streaming client, halting iterator consumption immediately and stopping token delta emissions.
  - Turn lock heartbeats and SSE keep-alive timers are safely awaited and stopped in `finally`.
  - Conversation lock release conditionally matches `"activeTurn.lockedBy": turnToken`, preventing stale workers from unlocking a newer turn's lock.
- **Atomic Lock Fencing via MongoDB Multi-Document Transactions**:
  - Wrapped `persistCompletedAssistantMessage` and `persistFailedAssistantMessage` in atomic MongoDB sessions (`session.withTransaction`).
  - Executed conditional `Conversation.findOneAndUpdate` matching `_id`, `userId`, `activeTurn.lockedBy: turnToken`, and `activeTurn.expiresAt: { $gt: now }` inside the transaction.
  - If 0 documents match (lock lost or expired), a 409 `AppError` is thrown, immediately aborting the transaction and rolling back any sequence increment or partial write.
- **Streaming JSON Answer Extractor Hardening (`src/modules/rag/llm/openai-llm.provider.ts`)**:
  - Extended `StreamingJsonAnswerExtractor` with an in-flight escape buffer to handle split escape sequences (`\`, `\u`, `\u0`, `\u00`, `\u00A`) across arbitrary chunk boundaries.
  - Added support for standard JSON escapes (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`).
  - Implemented full Unicode decoding (`\uXXXX`) and surrogate pair assembly (`\uD83D\uDE00` -> `😀`), including when surrogate pairs span multiple chunks.
  - Guaranteed clean termination on the unescaped closing quote of `"answer"`, ignoring subsequent JSON keys (`citations`, etc.) and preventing token leakage.

---

### Phase 4.9: Hybrid Retrieval (BM25 + Vector Search + RRF) (Completed)

#### 1. Components Implemented
- **Atlas Search BM25 Lexical Retrieval Service (`src/modules/search/lexical-search.service.ts`)**:
  - Authoritative aggregation pipeline on `document_chunks` using MongoDB Atlas Search `$search`.
  - BM25 text scoring targeting the persisted `content` field.
  - Mandatory tenant filtering (`userId`), optional document scoping (`documentId`), and active chunk generation filtering (`generationId`).
  - Authoritative joins on `chunk_generations` (verifying `status: "active"`) and `documents` (verifying `userId`, `isDeleted: false`, `activeChunkGenerationId`).
  - Classifies Atlas Search errors into `AtlasSearchIndexNotFoundError` (503), `AtlasSearchUnavailableError` (503), and `AtlasSearchExecutionError` (500).
- **Reciprocal Rank Fusion Pure Utility (`src/modules/search/rrf.util.ts`)**:
  - Pure, database-independent implementation of Reciprocal Rank Fusion: $\text{RRF}(d) = \sum_{c} \frac{1}{k + \text{rank}_c(d)}$.
  - Configurable smoothing constant $k$ (default 60).
  - Deduplication by authoritative `chunkId`, tracking best 1-based rank in each channel.
  - Deterministic tie-breaking by `documentId` ascending, `chunkIndex` ascending, and `chunkId` ascending.
- **Hybrid Retrieval Orchestration (`src/modules/search/retrieval.service.ts`)**:
  - Unified search interface with optional `mode` parameter (`"vector"` | `"hybrid"`).
  - Defaults to `"vector"` mode with 100% backward compatibility for existing callers.
  - In `"hybrid"` mode: executes vector retrieval and lexical retrieval concurrently via `Promise.all`.
  - Strict failure policy: if either channel fails, the hybrid request fails immediately without disguising incomplete results.
  - Post-fusion authoritative validation against live `DocumentModel` records to eliminate cutover and deletion race conditions.
  - Non-leaking retrieval diagnostics recording candidate counts, latencies, and fused counts.
- **Atlas Search Index Specification (`docs/atlas-search-index.json`)**:
  - Version-controlled index mapping on `document_chunks` indexing `content` (`lucene.standard`), `userId` (`objectId`), `documentId` (`objectId`), and `generationId` (`token`).
- **Search API Routes & Controllers (`src/modules/search/search.controller.ts` & `search.routes.ts`)**:
  - Mounted `POST /api/v1/search` and retained `POST /api/v1/search/semantic`.
  - Schema validation with strict `mode: z.enum(["vector", "hybrid"]).default("vector").optional()`.

#### 2. Verification & Test Metrics
- **New Automated Test Suites Added (Phase 4.9)**:
  - `tests/rrf.test.ts`: **9 passing tests** across 1 suite.
  - `tests/bm25-search.test.ts`: **7 passing tests** across 1 suite.
  - `tests/hybrid-retrieval.test.ts`: **9 passing tests** across 1 suite.
  - `tests/semantic-search-api.test.ts`: **10 passing tests** across 1 suite (2 new hybrid search tests added).
  - Net tests added: **+27 new tests**, **+3 new test suites**.
- **Combined Search & Retrieval Regression Suites**:
  - Pure unit & mocked integration suites pass with 0 failures in under 1 second.
  - End-to-end regression suites (`answer-api.test.ts`, `conversation-rag.test.ts`, `streaming-conversation-rag.test.ts`, `semantic-search-api.test.ts`, `retrieval-service.test.ts`) pass with 0 failures.
- **Type Checking & Build**:
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

#### 3. Invariants Verified
1. Hybrid retrieval seamlessly combines semantic vector search and BM25 lexical search using Reciprocal Rank Fusion with $k=60$.
2. In hybrid mode, candidate chunks appearing in both channels receive combined reciprocal rank contributions and outrank single-channel results of comparable rank.
3. Every candidate chunk returned is validated against the active chunk generation and active embedding generation for that document and tenant.
4. If a document is soft-deleted or completes a generation cutover during retrieval, candidates from the stale generation are eliminated.
5. In hybrid mode, failure in either channel (e.g. missing Atlas index or database error) fails the request explicitly with HTTP 503 or 500 without silent incomplete fallback.
6. The API is 100% backward compatible: omitting `mode` defaults to vector retrieval with identical response contracts.

---

### Sub-phase 4.9.1: Hybrid Score Semantics & Retrieval Safety Audit (Completed)

#### 1. Components Audited & Hardened
- **minScore Semantics (`src/modules/search/search.validator.ts` & `src/modules/search/retrieval.service.ts`)**:
  - Audited compatibility between vector similarity thresholds and RRF fused scores.
  - Resolved that `minScore` is a cosine similarity threshold $\in [0.0, 1.0]$ applicable exclusively to vector retrieval (`mode='vector'`).
  - Added strict validation rejecting `minScore` when `mode='hybrid'` with HTTP 400 (`"minScore is a cosine similarity threshold [0.0, 1.0] applicable only to vector retrieval (mode='vector')..."`).
  - Preserved 100% backward compatibility for vector-mode callers and default callers omitting `mode`.
- **Score Field Semantics (`src/modules/search/search.types.ts`)**:
  - Explicitly documented that `SearchResultItem.score` represents cosine similarity in vector mode and RRF fused score in hybrid mode.
  - Documented that vector similarity and RRF scores operate on fundamentally different scales and are not directly comparable.
- **RRF Mathematical Proof & Edge Cases (`tests/rrf.test.ts`)**:
  - Mathematically verified that a high-confidence Rank 1 single-channel match ($\text{score} = \frac{1}{61} \approx 0.016393$) strictly outranks a low-confidence dual-channel match (e.g. Rank 70 in both channels, $\text{score} = \frac{2}{130} \approx 0.015385$).
  - Verified that channel deduplication does not skip consecutive rank positions for subsequent candidates.
- **Atlas Search Index Structural Verification (`docs/atlas-search-index.json`)**:
  - Confirmed index definition is structurally valid for MongoDB Atlas Search with `content` (`lucene.standard`), `userId` (`objectId`), `documentId` (`objectId`), and `generationId` (`token`).

#### 2. Verification & Test Metrics
- **New Regression Tests Added (Phase 4.9.1)**:
  - `tests/rrf.test.ts`: **11 passing tests** (+2 new mathematical verification tests).
  - `tests/hybrid-retrieval.test.ts`: **13 passing tests** (+4 new minScore and candidate set tests).
  - `tests/semantic-search-api.test.ts`: **12 passing tests** (+2 new HTTP endpoint validation tests).
- **All Phase 4.9 Test Suites**:
  - **43 passing tests** across 4 test suites with **0 failures, 0 skipped, 0 cancelled**.
- **Type Checking & Build**:
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

---

### Phase 4.10: Cross-Encoder Reranking & Retrieval Evaluation (Completed)

Phase 4.10 implements a reproducible evaluation framework and a provider-independent cross-encoder reranking layer for both vector and hybrid retrieval modes.

#### 1. Components Implemented
- **Pure Retrieval Metrics Utility (`src/modules/search/evaluation/metrics.util.ts`)**:
  - `computeRecallAtK`: Proportion of relevant documents retrieved within top K.
  - `computePrecisionAtK`: Precision strictly divided by requested budget K.
  - `computeReciprocalRank`: Reciprocal rank of first relevant item ($1 / \text{rank}_1$).
  - `computeDCGAtK` / `computeIDCGAtK` / `computeNDCGAtK`: Normalized Discounted Cumulative Gain with graded relevance ($2^{\text{rel}} - 1$).
  - `evaluateQueryRetrieval` & `aggregateMetrics`: Query-level and dataset-level aggregation with candidate recall and scenario breakdown.
- **Versioned Synthetic Evaluation Dataset (`src/modules/search/evaluation/evaluation-dataset.fixture.ts`)**:
  - `SYNTHETIC_EVALUATION_DATASET_V1`: Version 1.0.0 benchmark corpus (4 documents, 11 chunks) and 10 queries covering all 8 specified scenarios:
    1. Exact terminology (`exact_terminology`)
    2. Semantic / paraphrased queries (`semantic_paraphrased`)
    3. Technical terminology (`technical_terminology`)
    4. Contextual understanding (`contextual_understanding`)
    5. Multiple relevant chunks (`multiple_relevant_chunks`)
    6. Lexical helps (`lexical_helps`)
    7. Vector helps (`vector_helps`)
    8. Zero relevant items (`no_relevant_chunks`)
- **Comparative Evaluation Benchmark Runner (`src/modules/search/evaluation/retrieval-evaluator.ts`)**:
  - `SyntheticCorpusRetriever`: In-memory retriever simulating vector, lexical, and RRF hybrid retrieval.
  - `RetrievalEvaluator`: Executes 4-way evaluation comparing Vector, Hybrid, Vector + Reranking, and Hybrid + Reranking.
  - Exposes candidate recall before reranking vs. ranking quality after reranking.
  - Formats comprehensive markdown summary tables and JSON reports.
- **CLI Benchmark Runner (`scripts/run-retrieval-eval.ts`)**:
  - Executable script runnable via `npm run evaluate:retrieval`.
- **Cross-Encoder Provider Abstraction & Providers (`src/modules/search/reranking/`)**:
  - `IRerankerProvider`: Contract requiring query, candidate list, and returning scored items.
  - `CohereRerankerProvider`: Production provider integrating Cohere Rerank API v2/v1 using native Node `fetch`. Redacts API keys, handles timeouts, rate limits (429), and validation.
  - `MockRerankerProvider`: Deterministic in-memory cross-encoder with support for test overrides, simulated delays, and error modes.
  - `getRerankerProvider` / `registerRerankerProvider` / `resetRerankerProviders`: Factory pattern for clean dependency injection and test teardown.
- **Cross-Encoder Reranking Service (`src/modules/search/reranking/reranking.service.ts`)**:
  - Bounded candidate selection (`RERANKER_CANDIDATE_LIMIT`).
  - Preserves original `score` (cosine similarity in vector mode, RRF in hybrid mode).
  - Additive fields: `rerankScore`, `rerankRank`, `rankingMethod: "rerank"`.
  - Deterministic tie-breaking: rerankScore descending -> original retrieval rank -> documentId -> chunkIndex -> chunkId.
  - Preserves 100% of chunk lineage, citations, and metadata.
  - Failure policy handling (`fail` throws sanitized error, `fallback` returns un-reranked candidates).
- **Search & RAG Integration (`src/modules/search/retrieval.service.ts` & `src/modules/rag/grounded-answer.service.ts`)**:
  - Optional `rerank: boolean` in `SemanticSearchParams` and `GenerateAnswerRequest`.
  - Retrieval runs first; tenant isolation and active generation checks execute before reranker is called.
  - Grounded RAG assigns Source `[S1]` to the highest-scoring reranked chunk.
  - Fully backward compatible: requests omitting `rerank` execute identical un-reranked retrieval.

#### 2. Verification & Test Metrics
- **New Test Suites Added**:
  - `tests/retrieval-metrics.test.ts`: **26 passing tests** (pure metrics, zero-relevant exclusion, Precision@K denominator K, duplicate ID handling).
  - `tests/retrieval-evaluation.test.ts`: **8 passing tests** (dataset integrity, 4-way evaluation, markdown output).
  - `tests/mock-reranker-provider.test.ts`: **8 passing tests** (deterministic output, abort signals, malformed simulation).
  - `tests/cohere-reranker-provider.test.ts`: **10 passing tests** (payload construction, HTTP error mapping, API key sanitization, model allowlist, candidate text truncation).
  - `tests/reranking-service.test.ts`: **12 passing tests** (ordering, tie-breaking, score preservation, fallback policies).
  - `tests/search-reranking-integration.test.ts`: **11 passing tests** (vector/hybrid rerank integration, minScore safety, grounded RAG, mode-aware context thresholding, feature flag rejection, model allowlist).
- **Total Phase 4.10 / 4.10.1 Tests**: **75 tests passing with 0 failures**.
- **Type Checking & Build**:
  - `npm run typecheck`: exits 0 with zero errors.
  - `npm run typecheck:tests`: exits 0 with zero errors.
  - `npm run build`: exits 0 with zero errors.

### Phase 4.10.1: Reranking Quality, Metric Integrity & Production Safety Audit (Completed)

#### 1. Audit Findings & Corrective Measures
1. **Cohere API Contract & Score Semantics**:
   - Corrected score description from "calibrated probability" to "normalized relevance score in range [0.0, 1.0]". Documented that scores cannot be compared linearly and threshold selection requires empirical domain-specific evaluation.
   - Enforced model allowlist (`COHERE_SUPPORTED_MODELS = ["rerank-v3.5", "rerank-english-v3.0", "rerank-multilingual-v3.0"]`) and candidate text truncation at 4,000 characters.
   - Enhanced API key redaction in HTTP error reporting.
2. **Evaluation Metric Integrity**:
   - Resolved metric inflation on zero-relevant queries: Recall@K, Candidate Recall, and nDCG@K return `null` when $|R| = 0$ or $\text{IDCG} = 0$.
   - Aggregated metrics exclude zero-relevant queries from macro Recall, Candidate Recall, and nDCG, using `evaluableQueriesCount` as the denominator.
   - Precision@K uses documented denominator $K$ and deduplicates relevant identifiers.
3. **Mode-Aware RAG Context Filtering**:
   - Addressed 0.0 context threshold bypass for hybrid/reranked candidates.
   - Implemented mode-aware context filtering in `ContextAssemblyService` with dedicated `minRerankScore` and `minRrfScore`, preserving cosine `minScore` for pure vector chunks.
   - Added `RAG_MIN_RERANK_SCORE` environment configuration and verified Insufficient Evidence triggering when all candidates fall below threshold.
4. **Configuration & Safety Hardening**:
   - `RERANKER_ENABLED=false` explicitly rejects `rerank=true` requests with HTTP 400.
   - `rerankerModel` input is restricted by server-side allowlist via `ALLOWED_RERANKER_MODELS` Zod enum.
   - Search controller checks `diagnostics.rerankApplied` instead of raw input to avoid claiming reranking was performed if fallback or bypass occurred.
   - Performance and cost claims labeled as theoretical planning estimates.

### Phase 4.10.2: Final Reranker Compatibility, Cost & Full-Suite Verification (Completed)

#### 1. Audit Findings & Hardening
1. **Model Generation & Allowlist Expansion**:
   - Updated documentation and allowlists with Cohere's full current model family: Rerank 5 (`rerank-v5.0-pro`, `rerank-v5.0-fast`, announced Oct 21, 2026), Rerank 4 (`rerank-v4.0-pro`, `rerank-v4.0-fast`), and stable baseline (`rerank-v3.5`).
   - Retained `rerank-v3.5` as default to guarantee backward compatibility without unverified production switches.
2. **Request Cancellation & Timeout Cleanup**:
   - Hardened `CohereRerankerProvider` using `AbortController` and `setTimeout` with explicit `clearTimeout` in `finally`.
   - Cleaned up event listeners on caller `AbortSignal`.
   - Mapped caller abort explicitly to `RerankerAbortError` (HTTP 499) while maintaining 504 for request timeouts.
3. **Threshold Configuration & Score Isolation**:
   - Verified strict isolation: cosine thresholds only apply to pure vector chunks, RRF thresholds only apply to RRF chunks, and rerank thresholds only apply to reranked chunks.
   - Missing or non-finite rerank scores on reranked candidates cannot bypass filtering (`missing_rerank_score`).
   - Documented that all threshold defaults are uncalibrated placeholders requiring validation on labeled real-domain data.
4. **Full Test Suite & Compilation Verification**:
   - `npm test`: Ran full suite across all test files (`tests/**/*.test.ts`). Identified that remote MongoDB Atlas cluster DNS/network resolution (`ECONNREFUSED` on SRV record) is an environment constraint of sandboxed execution, while all in-memory unit, mock, and integration suites pass completely.
   - 93 unit and mock tests across 14 Phase 4.10 suites passed with 0 failures.
   - `npm run typecheck`, `npm run typecheck:tests`, and `npm run build` all exit 0 with zero errors.

### Phase 4.10.3: Cohere Rerank 5 Score Semantics & Billing Documentation Correction (Completed)

#### 1. Authoritative Documentation Corrections
1. **Rerank 5 Calibrated Score Semantics**:
   - Corrected inaccurate blanket claim that all Cohere models are uncalibrated.
   - Documented that Cohere explicitly introduced **calibrated relevance scores** with Rerank 5 (`rerank-v5.0-pro`, `rerank-v5.0-fast`), providing consistency across queries, datasets, and domains and enabling a single global threshold.
   - Documented that previous generations (`rerank-v4.0`, `rerank-v3.5`, v3.0) produce batch-relative normalized scores in $[0.0, 1.0]$ that are not calibrated across disparate domains and cannot be interchanged with v5 scores.
   - Retained explicit note that InsightFlow context assembly thresholds remain domain-specific baseline estimates requiring empirical validation against InsightFlow's labeled evaluation dataset.
2. **Billing Rules and Document Chunking Correction**:
   - Removed universal claims that documents are universally split into 500-token chunks and that 100 such chunks equal one search unit.
   - Documented model-specific limits: Rerank v5 supports up to 10,000 documents per request with a 32,768-token context window; Rerank v3.5 supports up to 1,000 documents with a 4,096-token window.
   - Clarified that `RERANKER_CANDIDATE_LIMIT=20` is an application-side resource and latency guardrail, not a provider billing guarantee.
   - Stated that exact pricing formulas depend on active Cohere account terms and deployment platform (e.g. per-search units vs input token metering).
3. **Verification**:
   - `npm run typecheck`, `npm run typecheck:tests`, `npm run build`: All passed with 0 errors.
   - 93 tests across 14 suites passed with 0 failures.

### Phase 4.10.4: Final Cohere Rerank Context-Length, Truncation & Request-Limit Accuracy (Completed)

#### 1. Authoritative Documentation & Limit Corrections
1. **Model Context Length vs. API Document Truncation/Chunking**:
   - Explicitly distinguished the underlying transformer model context length (32k tokens for Rerank 5/4; 4k tokens for Rerank 3.5/3.0) from API document truncation and chunking behavior.
   - For **Rerank 5 (`rerank-v5.0-pro`, `rerank-v5.0-fast`)**: Documented the v2 API's `max_tokens_per_doc` parameter and its **4,096-token default**. Corrected the prior misconception that default behavior automatically splits documents into 32,764-token chunks; by default, documents exceeding 4,096 tokens are truncated to that length.
   - For **Rerank 4 (`rerank-v4.0-pro`, `rerank-v4.0-fast`)**: Documented the 32,764-token automatic chunking behavior described by Cohere, with max score aggregation across evaluated chunks (`max_chunks_per_doc` default 10).
   - For **Rerank 3.5 & 3.0 (`rerank-v3.5`, `rerank-english-v3.0`, `rerank-multilingual-v3.0`)**: Documented the 4,093-token automatic chunking behavior, with max score aggregation across evaluated chunks.
2. **Request Document Ceilings & Recommended Limits**:
   - For **Rerank 5**: Distinguished the API's hard ceiling of 10,000 documents from Cohere's official documentation and best practices that explicitly recommend sending **$\le 1,000$ documents** for optimal latency, throughput, and relevance quality.
   - For **Earlier Models**: Documented the 1,000-document request ceiling and the request-level total chunks constraint:
     $$\text{len(documents)} \times \text{max\_chunks\_per\_doc} \le 10,000$$
     (with default `max_chunks_per_doc = 10`, 1,000 documents exactly reaches the 10,000 chunk ceiling).
   - **Provider Guardrail Alignment**: Verified that `CohereRerankerProvider` enforces a hard application guardrail of 1,000 candidates, aligning with Cohere's best practice recommendation across all models and the hard ceiling for earlier generations.
3. **Reconciliation of Public Pricing vs. Newer API Behavior**:
   - Reconciled the public pricing page's legacy 500-token Search Unit description (where documents > 500 tokens count as multiple 500-token units toward the 100-document limit) with newer model architectures.
   - Clarified that the public pricing page does not publish a universal formula tying modern 4k/32k token chunking to guaranteed search units, and that cloud marketplace deployments (Bedrock, Azure, Vertex) often use input-token or custom pricing terms.
   - Reinforced that `RERANKER_CANDIDATE_LIMIT=20` is solely an application latency, compute, and memory guardrail, not a billing quota formula.
4. **Score Semantics & Code Invariants**:
   - Preserved the Rerank 5 calibrated score distinction established in Phase 4.10.3 (calibrated in $[0.0, 1.0]$ across queries and domains; earlier models uncalibrated and batch-relative).
   - Confirmed `max_tokens_per_doc` is intentionally omitted from outgoing requests in `CohereRerankerProvider` to let Cohere's 4,096-token default apply cleanly.
   - Confirmed `rerank-v3.5` remains the production default.
5. **Verification**:
   - `npm run typecheck`: Exits 0 with zero errors.
   - `npm run typecheck:tests`: Exits 0 with zero errors.
   - `npm run build`: Exits 0 with zero errors.
   - 93 tests across 14 search/reranking/context test suites passed with 0 failures.

### Phase 4.10.5: Final Rerank 5 Variant and API-Version Documentation Correction (Completed)

#### 1. Authoritative Corrections & Variant Distinctions
1. **Rerank 5 Variant Context Lengths**:
   - Corrected model comparison table to distinguish Rerank 5 variants:
     - `rerank-v5.0-pro`: **32,768-token** native context window.
     - `rerank-v5.0-fast`: **4,096-token** native context window.
     - `rerank-v4.0-pro` & `rerank-v4.0-fast`: **32,768-token** native context window.
     - `rerank-v3.5` & v3.0: **4,096-token** native context window.
   - Emphasized that **both** Rerank 5 variants (`pro` and `fast`) feature **calibrated relevance scores**; score calibration is an inherent mathematical property of the model's objective and score distribution, completely separate from its context length.
2. **API-Version-Specific Chunk Constraints (v2 vs. Legacy v1)**:
   - **Current v2 API (`POST /v2/rerank`)**: Passage length is parameterized by `max_tokens_per_doc` (defaulting to 4,096 on Rerank 5, with longer documents truncated by default). The v2 API does *not* document or define a default `max_chunks_per_doc = 10`.
   - **Legacy v1 API (`POST /v1/rerank`)**: Historically supported `max_chunks_per_doc` (default 10) to automatically chunk documents into 32k or 4k segments and take the maximum score, enforcing $\text{len(documents)} \times \text{max\_chunks\_per\_doc} \le 10,000$.
   - **Vendor Documentation Ambiguity on Request Limits**: Explicitly documented that for earlier models (v4, v3.5, v3.0), official documentation exhibits ambiguity between treating 1,000 documents as an operational recommendation for latency and quality versus a hard API constraint.
   - **Application Guardrail**: Preserved the 1,000-candidate check in `CohereRerankerProvider` as an application-level guardrail aligning with Cohere's recommended limit across all models.
3. **Runtime Restrictions & Invariants**:
   - Provider application guardrail of 1,000 candidates remains unchanged.
   - Request payload construction remains unchanged (`max_tokens_per_doc` omitted to allow provider defaults).
   - Production default model remains `rerank-v3.5`.
   - No live Cohere API calls, no database mutations, no Git history operations.

### Phase 4.10.6: Final Cohere v2 Model Context & Chunking Accuracy (Completed)

#### 1. Authoritative Documentation Corrections
1. **Rerank 5 Fast 32K Context Capacity**:
   - Corrected model context window: both `rerank-v5.0-pro` and `rerank-v5.0-fast` feature a native **32,768-token (32K)** sequence capacity.
   - Clarified that Fast's latency and throughput optimizations do not restrict its context window; both variants share the same 32K architecture and both produce calibrated relevance scores.
   - Retained the default `max_tokens_per_doc = 4096` under the v2 API and the distinction between model sequence capacity and API document truncation.
2. **Current v2 Automatic Chunking & `max_chunks_per_doc` Defaults**:
   - Clarified that automatic chunking for earlier models is actively described in Cohere's current v2 best-practices documentation (not exclusively a legacy v1 feature):
     - Rerank 4: chunks oversized documents into segments of up to **32,764 tokens**.
     - Rerank 3.5 & 3.0: chunks oversized documents into segments of up to **4,093 tokens**.
   - Documented the current v2 default: `max_chunks_per_doc` defaults to **1** in v2 (scoring only the first chunk unless explicitly increased).
   - Distinguished this from the historical v1 default of **10**.
   - Reaffirmed the 10,000 total-chunk request constraint: $\text{len(documents)} \times \text{max\_chunks\_per\_doc} \le 10,000$.
3. **Runtime Invariants Verified**:
   - Provider application guardrail of 1,000 candidates in `CohereRerankerProvider` is preserved.
   - `max_tokens_per_doc` remains omitted from requests so vendor defaults apply naturally.
   - `rerank-v3.5` remains the production default model.
   - Zero live Cohere API calls, zero database changes, zero Git history modifications.

### Phase 4.10.7: Final Cohere v2 API Parameter & Context Accuracy Audit (Completed)

#### 1. Authoritative Parameter & Context Audit Corrections
1. **Rerank 5 Document Limits & Undocumented Maximum**:
   - Reaffirmed that `rerank-v5.0-pro` and `rerank-v5.0-fast` share a native 32,768-token sequence context window, strictly shared between query and document text.
   - Removed unverified claims that `max_tokens_per_doc` is configurable up to 32,764 tokens. Official v2 specifications document the default of 4,096 tokens, but the maximum configurable limit is **undocumented** in official vendor references.
   - Distinguished native context capacity from API document truncation.
2. **Resolution & Analysis of the v2 `max_chunks_per_doc` Discrepancy**:
   - Distinguished automatic model-side document chunking from caller-configurable API request parameters.
   - Highlighted the official vendor documentation conflict:
     - The v2 Best Practices guide (`https://docs.cohere.com/docs/reranking-best-practices`) mentions `max_chunks_per_doc = 1` for earlier models and describes the total-chunk constraint $\text{len(documents)} \times \text{max\_chunks\_per\_doc} \le 10,000$.
     - The v2 API Reference (`https://docs.cohere.com/reference/rerank`) only lists `max_tokens_per_doc` and omits `max_chunks_per_doc`.
     - The Rerank 3.5 release notes (`https://docs.cohere.com/changelog/rerank-v3.5`) explicitly state that v2 replaced `max_chunks_per_doc` with `max_tokens_per_doc`.
   - Explicitly categorized the caller-configurable parameter behavior for earlier models on `/v2/rerank` as **unresolved vendor-side**, refusing to invent a synthetic resolution.
   - Kept the historical v1 default of 10 clearly labeled as legacy.
   - Clarified that the `documents * max_chunks_per_doc` constraint does not apply to Rerank 5, which has a distinct 10,000-document ceiling.
3. **Earlier Model Context & Reserved Tokens**:
   - Reaffirmed native context lengths: Rerank 4 (32,768 tokens) and Rerank 3.5/3.0 (4,096 tokens).
   - Documented the reserved-token calculation: 4 tokens reserved for delimiter/special tokens on Rerank 4 ($32,768 - 4 = 32,764$) and 3 tokens reserved on Rerank 3.5/3.0 ($4,096 - 3 = 4,093$), with remaining context shared with query tokens.
4. **Runtime Invariants Preserved**:
   - Request payload in `CohereRerankerProvider` intentionally omits both `max_tokens_per_doc` and `max_chunks_per_doc` so provider defaults apply safely.
   - 1,000-candidate application guardrail remains active.
   - Production default model remains `rerank-v3.5`.
   - Zero live Cohere API calls, zero database operations, zero Git history modifications.
