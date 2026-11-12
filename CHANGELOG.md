# Changelog

All notable changes to the InsightFlow platform will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added - Milestone 4 (Phase 4.2): PDF and DOCX Text Extraction
- **PDF Extraction Engine**: Implemented `PdfExtractor` using `unpdf` with `Uint8Array` binary handling, preflight page count inspection (`proxy.numPages`), per-page text extraction, aggregate UTF-8 byte counting (`Buffer.byteLength`), embedded metadata retrieval, scanned document detection, and encrypted PDF detection. Cooperative cancellation checkpoints documented honestly.
- **DOCX Extraction Engine**: Implemented `DocxExtractor` using `mammoth` for structured paragraph and table text extraction with pre-decompression ZIP archive validation and actual decompressed-byte metering via `zlib.inflateRawSync` with `maxOutputLength` (entry count, per-entry size, aggregate decompressed size, path traversal defense, and lying metadata protection).
- **Extractor Factory**: Implemented `extractorFactory` with case-insensitive MIME and file extension resolution.
- **Secure Cloudinary Downloader**: Implemented `DocumentDownloaderService` with short-lived signed URLs, exact endpoint allowlist (`api.cloudinary.com` and `res.cloudinary.com`), rejection of arbitrary subdomains/lookalikes, rejection of non-HTTPS, rejection of non-standard explicit ports and embedded credentials, HTTP redirect rejection (`redirect: "error"`), byte limit enforcement, and SHA-256 cryptographic checksum integrity checking.
- **Single-Copy Persistence & BSON Size Safety**: Refactored `DocumentExtraction` model to store extracted text exclusively in `pages[].text`, completely eliminating duplicate full-text fields in MongoDB. Added virtual getter `extractedText` reconstructing text on demand. Verified actual BSON serialization byte size (< 16 MB) using `mongoose.mongo.BSON.calculateObjectSize`.
- **Concurrency-Safe Versioning**: Enforced unique compound index `{ documentId: 1, extractionVersion: 1 }` with retry on duplicate key errors (code 11000) and deterministic sorting by `{ extractionVersion: -1, _id: -1 }`. Failed re-extractions preserve previous successful extraction results.
- **Atomic Lease-Fenced Transactional Persistence & Bounded Lease Extension**: Protected extraction writes and `DocumentModel` status updates inside a MongoDB transaction that executes an exclusive conditional write on `ProcessingJob` matching `{ _id: jobId, leaseToken, status: 'processing', leaseExpiresAt: { $gt: now } }`, updating `lockedAt: now` and atomically extending `leaseExpiresAt: persistenceExpiresAt` (default 30s). Strictly bounds transaction duration (`maxPersistenceTxMs`, 15s) and enforces safety margins before commit, preventing stale recovery sweepers from reclaiming active persistence jobs.
- **Dedicated Test TypeScript Configuration**: Added `tsconfig.test.json` and `npm run typecheck:tests` script extending the base TypeScript configuration to typecheck test files with strict type safety, resolving IDE diagnostics while keeping production builds focused on `src/`.
- **Bounded Additive Jitter Alignment**: Corrected retry backoff terminology from "Full Jitter" to "Bounded Additive Jitter" across code and documentation to match the mathematical formula $\min(\text{cap}, \text{base} \cdot 2^{\text{attempts}-1}) + \text{random}(0, 0.25 \times \text{expDelay})$.
- **Truthful Status Progression**: Extraction completion advances `document.processingStatus` to `chunking` with intermediate job progress at 35%, leaving `processingCompletedAt` unset until embeddings are generated.
- **Worker Handler Integration**: Replaced Phase 4.1 scaffold handler with `documentExtractionJobHandler` as default processing handler in `DocumentWorker`.
- **Automated Test Suite**: Added 49 automated tests (130 total tests passing across backend) covering PDF/DOCX extractors, downloader integrity, Cloudinary exact host validation, port/credential rejection, ZIP bomb/lying-metadata/traversal guards, actual BSON serialization limits, concurrency-safe versioning, atomic lease-fenced worker persistence, bounded lease extension, transaction bound abort safety, and heartbeat concurrency.

### Added - Milestone 4 (Phase 4.1): Background Job Infrastructure
- **MongoDB-Backed Queue Engine**: Implemented `JobQueueService` utilizing the existing `processing_jobs` collection with atomic lease management.
- **Atomic FIFO Job Claiming**: Multi-worker concurrency safety using single-document atomic `findOneAndUpdate` with unique lease token assignment.
- **Unique Lease Tokens & Heartbeats**: Dynamic lease token generation and periodic heartbeat renewal (`renewLease`) preventing stale worker overwrites.
- **Stale Job Crash Recovery**: Atomic recovery sweeper (`releaseStaleJobs`) requeuing expired leases with exponential backoff or marking failed after exhausting max attempts.
- **Duplicate Job Prevention**: Partial unique index on sparse `activeKey` (`${documentId}:${jobType}`) preventing concurrent duplicate active jobs.
- **Standalone Document Worker**: Executable background worker (`src/workers/document-worker.ts`) with graceful shutdown (`SIGTERM`/`SIGINT`) and configurable concurrency.
- **Automated Test Suite**: Added 18 automated queue engine and worker tests (81 total tests passing across backend).

## [1.2.0] - 2026-11-06

### Added - Milestone 3: Document Upload & Cloudinary Storage
- **Cloudinary Authenticated Storage**: Integrated official Cloudinary SDK v2 with authenticated raw delivery (`resource_type: raw`, `type: authenticated`).
- **Multipart Document Upload**: `POST /api/v1/documents/upload` supporting PDF and DOCX files up to 20 MB with rate limiting.
- **Deep File Content Validation**: Byte-level validation for PDF (`%PDF-` header and `%%EOF` trailer) and DOCX (OPC ZIP packaging, `[Content_Types].xml`, and WordprocessingML schemas).
- **Zip-Bomb Decompression Protection**: Enforced 2 MB ceiling (`MAX_DECOMPRESSED_ENTRY_BYTES`) on XML decompression during DOCX validation.
- **Server-Controlled Public IDs**: Cryptographically random UUID identifiers preserving file extensions.
- **Cryptographic Integrity**: SHA-256 checksums calculated and persisted for uploaded documents.
- **Compensating Rollback**: Automatic Cloudinary asset destruction if MongoDB metadata persistence fails.
- **Multi-Tenant Document Management**:
  - `GET /api/v1/documents`: User-isolated listing with pagination, sorting, and processing status filtering.
  - `GET /api/v1/documents/:id`: Document details retrieval scoped to authenticated user and active state.
  - `GET /api/v1/documents/:id/download`: Authorized signed download URLs with 5-minute expiry and smart extension resolution.
  - `DELETE /api/v1/documents/:id`: Cloudinary asset destruction and MongoDB soft deletion (`isDeleted: true`).
- **Processing Job Scheduling**: Enqueues queued `full_processing` jobs in `processing_jobs` collection upon document creation.
- **Automated Test Suite**: 34 automated tests (63 total across backend) covering uploads, validation, download signing, soft deletion, and error recovery.

## [1.1.0] - 2026-11-06

### Added - Milestone 2: Authentication & Authorization System
- **User Registration**: `POST /api/v1/auth/register` with Zod validation, email normalization, bcrypt (12 rounds) hashing, and default role assignment.
- **User Login**: `POST /api/v1/auth/login` with timing attack protection (dummy bcrypt compare), rate limiting, and HttpOnly cookie generation.
- **Dual JWT Token Architecture**:
  - Short-lived Access Token (15m, signed with `JWT_ACCESS_SECRET`).
  - Long-lived Refresh Token (7d, signed with `JWT_REFRESH_SECRET`).
- **Atomic Refresh Token Rotation & Token-Family Strategy**: `POST /api/v1/auth/refresh` rotating tokens atomically using MongoDB single-document write locks without distributed transactions.
- **Token Reuse Detection**: Immediate session revocation upon presenting previously consumed refresh tokens.
- **Session Revocation**:
  - `POST /api/v1/auth/logout` revokes current session and clears refresh cookie.
  - `POST /api/v1/auth/logout-all` revokes all active sessions and increments user `tokenVersion`.
  - In-memory TTL `RevokedSessionRegistry` prevents unnecessary database lookups.
- **User Profile Management**:
  - `GET /api/v1/users/me` returns sanitized user profile.
  - `PATCH /api/v1/users/me` allows updating full name, profile picture, and preferences while strictly rejecting unauthorized field changes.
- **Password Change**: `POST /api/v1/users/change-password` with current password verification, duplicate prevention, and automatic multi-device session revocation.
- **Role-Based Access Control**: `requireRole(...roles)` middleware protecting administrative endpoints.
- **CSRF & Cookie Protection**: HttpOnly, SameSite, path-restricted cookies with Origin/Referer matching.
- **Automated Test Suite**: 29 automated tests verifying registration, login, token rotation, reuse detection, concurrent refresh, logout, profile updates, password changes, CSRF protection, and role authorization.
- **Documentation**:
  - `docs/AUTHENTICATION_ARCHITECTURE.md` with Mermaid sequence diagrams and security rationale.
  - `docs/FRONTEND_INTEGRATION.md` detailing frontend Axios configuration, interceptors, and error handling.
  - Updated `docs/API_CONTRACT.md` and `docs/IMPLEMENTATION_SUMMARY.md`.

## [1.0.0] - 2026-11-06

### Added - Milestone 1: Database Architecture and Data Models
- Initial Mongoose schemas, types, and indexes for `users`, `sessions`, `documents`, `document_chunks`, `conversations`, `messages`, and `processing_jobs`.
- Express 5 application setup with Helmet, CORS, and health check endpoint.
