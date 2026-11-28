# InsightFlow Backend Production Readiness & Deployment Verification

> **Document Version:** 1.0.0
> **Target Release:** Phase 5.1.0
> **Status:** Production-Ready Verification Specification
> **Backend Base Directory:** `/Users/Devam/InsightFlow/insightflow-backend`
> **Last Updated:** 2026-11-28

---

## 1. Executive Summary

InsightFlow backend is an enterprise document intelligence and retrieval-augmented generation (RAG) platform. The system is architected for dual deployment profiles:
1. **Cloud Production / Staging Profile:** MongoDB Atlas (Replica Set), Cloudinary authenticated document storage, OpenAI embeddings (`text-embedding-3-small`), OpenAI LLM (`gpt-4o-mini`), Atlas Vector Search & Atlas BM25 Search with optional Cohere cross-encoder reranking.
2. **Local Zero-Cost Profile:** MongoDB Community Server (local replica set or standalone), Local filesystem storage (`./storage/documents`), Ollama local embeddings (`nomic-embed-text`), Ollama local LLM (`gemma3:4b`), Local vector retrieval & BM25 retrieval with Reciprocal Rank Fusion (RRF), and mock heuristic reranking.

This document outlines the strict production readiness criteria, security enforcement, infrastructure requirements, operational procedures, verification commands, and operational caveats.

---

## 2. Required Production Environment Configuration

When deploying with `NODE_ENV=production`, the configuration engine enforces strict, fail-closed validation rules. Startup terminates immediately (`process.exit(1)`) with descriptive diagnostics if critical parameters are insecure, default, or missing.

### 2.1 Critical Production Configuration Parameters

| Environment Variable | Required In Production | Production Constraints & Validation Rules | Insecure Default / Rejected Values |
|---|---|---|---|
| `NODE_ENV` | Yes | Must be explicitly `"production"`. | `"development"`, `"test"` |
| `PORT` | Optional (default: `5000`) | Integer between `1` and `65535`. | Non-numeric or out-of-range values |
| `FRONTEND_URL` | Yes | Valid URL of the deployed frontend web application (e.g., `https://app.insightflow.com`). Used for CORS origins and CSRF protection. | Missing or malformed URLs |
| `MONGODB_URI` | Yes | Valid connection string starting with `mongodb://` or `mongodb+srv://`. Must target a dedicated production database. | Cannot contain `insightflow_test` or `unused_unit_test`. |
| `JWT_ACCESS_SECRET` | Yes | Minimum 32 characters, cryptographically random string. | Cannot be identical to `JWT_REFRESH_SECRET`. Cannot contain `"placeholder"`, `"your_jwt_access_secret"`, or `"change_me"`. |
| `JWT_REFRESH_SECRET` | Yes | Minimum 32 characters, cryptographically random string. | Cannot be identical to `JWT_ACCESS_SECRET`. Cannot contain `"placeholder"`, `"your_jwt_refresh_secret"`, or `"change_me"`. |
| `JWT_ACCESS_EXPIRES_IN` | Optional (default: `15m`) | Valid time string (e.g., `"15m"`). | Empty string |
| `JWT_REFRESH_EXPIRES_IN` | Optional (default: `7d`) | Valid time string (e.g., `"7d"`). | Empty string |
| `COOKIE_SECURE` | Yes | **Must be `true`** in production. Ensures refresh cookies are only sent over TLS/HTTPS. | Cannot be `"false"` or `false`. |
| `COOKIE_SAME_SITE` | Optional (default: `lax`) | `"lax"` (standard same-site) or `"strict"`. Use `"none"` only if frontend is on a different root domain with TLS. | Values other than `lax`, `strict`, `none` |
| `COOKIE_DOMAIN` | Optional | Shared cookie domain for subdomain authentication (e.g., `.insightflow.com`). | Invalid domain syntax |
| `STORAGE_PROVIDER` | Yes | `"cloudinary"` (cloud storage) or `"local"` (persistent local disk / volume mount). | Unsupported providers (e.g., `"s3"`, `"gcs"`) |
| `CLOUDINARY_CLOUD_NAME` | Conditional | Required when `STORAGE_PROVIDER=cloudinary`. | Empty or containing `"placeholder"`, `"test_cloud_name"` |
| `CLOUDINARY_API_KEY` | Conditional | Required when `STORAGE_PROVIDER=cloudinary`. | Empty or containing `"placeholder"`, `"test_api_key"` |
| `CLOUDINARY_API_SECRET` | Conditional | Required when `STORAGE_PROVIDER=cloudinary`. | Empty or containing `"placeholder"`, `"test_api_secret"` |
| `LOCAL_STORAGE_PATH` | Conditional | Required when `STORAGE_PROVIDER=local`. Absolute or relative path to storage directory. | Cannot resolve to filesystem root `/`, application root `.`, or any directory named `public` or `static`. |
| `EMBEDDING_PROVIDER` | Yes | `"openai"` or `"ollama"`. **Mock provider is strictly rejected in production.** | `"mock"` (fails startup) |
| `OPENAI_API_KEY` | Conditional | Required when `EMBEDDING_PROVIDER=openai` or `LLM_PROVIDER=openai`. | Empty, `"mock-openai-key"`, or containing `"placeholder"` |
| `LLM_PROVIDER` | Yes | `"openai"` or `"ollama"`. **Mock provider is strictly rejected in production.** | `"mock"` (fails startup) |
| `RETRIEVAL_ENGINE` | Yes | `"atlas"` (Atlas Vector Search & BM25) or `"local"` (Local Cosine Vector Search & Local In-Memory BM25). | Any value other than `"atlas"` or `"local"` |
| `RERANKER_ENABLED` | Optional (default: `false`) | `"true"` or `"false"`. | Non-boolean string |
| `RERANKER_PROVIDER` | Conditional | If `RERANKER_ENABLED=true`, must be `"cohere"`. **Mock reranker is rejected when enabled in production.** | `"mock"` when `RERANKER_ENABLED=true` |
| `COHERE_API_KEY` | Conditional | Required when `RERANKER_ENABLED=true` and `RERANKER_PROVIDER=cohere`. | Empty or containing `"placeholder"` |
| `SHUTDOWN_GRACE_PERIOD_MS`| Optional (default: `10000`) | Bounded timeout in milliseconds for in-flight requests and connections during shutdown. | Non-integer, `<= 0` |

---

## 3. Secure Deployment Configuration Checklist

Prior to launching in a staging or production environment, operators must verify:

- [ ] **HTTPS / TLS Termination:** Ensure a reverse proxy (e.g., NGINX, Cloudflare, AWS ALB) terminates TLS with HTTP/2 or HTTP/1.1 and forwards `X-Forwarded-Proto: https`.
- [ ] **Frontend Origin Matching:** `FRONTEND_URL` is set to the exact production web client origin (e.g., `https://app.insightflow.com`).
- [ ] **Distinct 256-bit Secrets:** `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are generated using cryptographically secure random bytes (e.g., `openssl rand -hex 32`) and are completely different.
- [ ] **Cookie Security:** `COOKIE_SECURE=true` is set. If frontend and API share a parent domain (e.g. `app.insightflow.com` and `api.insightflow.com`), configure `COOKIE_DOMAIN=.insightflow.com` with `COOKIE_SAME_SITE=lax`.
- [ ] **Anti-CSRF Header Propagation:** The frontend client includes `X-InsightFlow-Client: web` or standard `Content-Type: application/json` on all mutating requests.
- [ ] **Storage Volume Isolation:** If using `STORAGE_PROVIDER=local`, verify the storage mount point is outside the web server's static serving tree and has appropriate POSIX permissions (`0700` or `0750`).
- [ ] **Rate Limiting Visibility:** Reverse proxy passes client IP via `X-Forwarded-For` or `CF-Connecting-IP`, and Express `app.set('trust proxy', 1)` is enabled if running behind a trusted proxy.
- [ ] **No Secrets in Environment File Tracking:** No actual `.env` file is committed to version control (`.gitignore` must cover `.env`, `.env.*.local`).
- [ ] **Production Health/Ready Probes:** Container orchestrator (Kubernetes, ECS, Nomad) is configured with liveness probe on `/api/v1/health` and readiness probe on `/api/v1/ready`.

---

## 4. MongoDB & Infrastructure Requirements

### 4.1 Replica Set & Multi-Document Transactions
- **Requirement:** MongoDB cluster must run as a **Replica Set** (standalone instances without replica sets do not support transactions).
- **Justification:** Atomic document extraction cuts over chunks and updates generation IDs inside a multi-document session transaction (`withTransaction`).
- **Connection Scheme:** Use `mongodb+srv://` for Atlas or `mongodb://` with replica set parameters (`?replicaSet=rs0&w=majority`).
- **Connection Timeout:** Managed by `serverSelectionTimeoutMS: 10000`.

### 4.2 Database Indexes
The backend relies on the following indexes. Verify their existence before production traffic:

1. **Documents (`documents`):**
   - `{ userId: 1, createdAt: -1 }` (user document listing)
   - `{ userId: 1, processingStatus: 1 }` (status filtering)
   - `{ userId: 1, updatedAt: -1 }` (recency sorting)
2. **Document Chunks (`document_chunks`):**
   - `{ documentId: 1, chunkGenerationId: 1, chunkIndex: 1 }` (unique compound index)
   - `{ userId: 1, documentId: 1 }` (tenant isolation queries)
   - `{ userId: 1, chunkGenerationId: 1 }` (generation resolution)
3. **Document Embeddings (`document_embeddings`):**
   - `{ documentId: 1, embeddingGenerationId: 1, chunkIndex: 1 }` (unique compound index)
   - `{ documentId: 1, chunkGenerationId: 1, embeddingProfileId: 1 }` (lineage resolution)
   - `{ chunkId: 1, embeddingProfileId: 1 }` (chunk mapping)
   - `{ userId: 1, documentId: 1 }` (tenant isolation queries)
4. **Processing Jobs (`processing_jobs`):**
   - `{ activeKey: 1 }` (unique partial index where `activeKey` is a string)
   - `{ status: 1, createdAt: 1 }` (worker job polling)
   - `{ status: 1, nextRetryAt: 1, createdAt: 1 }` (backoff polling)
   - `{ status: 1, leaseExpiresAt: 1 }` (stale lease recovery)
   - `{ documentId: 1, jobType: 1 }` (job lifecycle lookups)
5. **Conversations (`conversations`):**
   - `{ userId: 1, lastMessageAt: -1 }` (conversation listing)
   - `{ userId: 1, updatedAt: -1 }`
   - `{ userId: 1, status: 1 }`
6. **Messages (`messages`):**
   - `{ conversationId: 1, sequence: 1 }` (unique compound index)
   - `{ conversationId: 1, createdAt: 1 }`
   - `{ userId: 1, conversationId: 1 }`

### 4.3 Atlas Search & Vector Search Indexes (When `RETRIEVAL_ENGINE=atlas`)
If operating with Atlas Search enabled:
- **Vector Index:** `vector_index_document_embeddings` on collection `document_embeddings`, vector path `embedding`, cosine similarity metric, dimensions matching `EMBEDDING_DIMENSIONS` (e.g. 1536 for OpenAI, 768 for nomic-embed-text).
- **Search Index:** `search_index_document_chunks` on collection `document_chunks`, indexing field `content` with standard lucene analyzer.

---

## 5. Storage Provider Configuration

InsightFlow supports two document storage backends:

### 5.1 Cloudinary Authenticated Storage (`STORAGE_PROVIDER=cloudinary`)
- **Mode:** Authenticated / Private upload mode. Assets are not publicly accessible by raw URL.
- **Signed Downloads:** The backend dynamically generates time-limited signed URLs (`/api/v1/documents/:id/download`) with 1-hour expiration.
- **Atomic Deletions:** Deleting a document invokes Cloudinary asset destruction (`api.delete_resources`) and rolls back if database changes fail.

### 5.2 Local Storage (`STORAGE_PROVIDER=local`)
- **Directory Path:** Configured via `LOCAL_STORAGE_PATH` (defaults to `./storage/documents`).
- **Path Sanitization:** The security layer (`local-storage.security.ts`) prevents:
  - Directory traversal attacks (`../`, `..\\`).
  - Null-byte injections (`\0`).
  - URL-encoded path escapements (`%2e%2e`).
  - Storing assets inside web-accessible root directories (`/`, `.`, `public`, `static`).
- **Disk Space Monitoring:** Operators must ensure the host mount has sufficient disk space. Uploads are strictly capped by `MAX_UPLOAD_SIZE_BYTES` (default 20MB).

---

## 6. LLM and Embedding Provider Configuration

### 6.1 OpenAI Provider (`EMBEDDING_PROVIDER=openai`, `LLM_PROVIDER=openai`)
- **Credentials:** Set `OPENAI_API_KEY`.
- **Default Models:** `text-embedding-3-small` (embeddings), `gpt-4o-mini` (chat / grounded answers).
- **Timeouts:** 30 seconds for both embeddings and LLM generation.
- **Retry Handling:** Exponential backoff with jitter on HTTP 429 (rate limits) and 5xx errors.

### 6.2 Ollama Local-First Provider (`EMBEDDING_PROVIDER=ollama`, `LLM_PROVIDER=ollama`)
- **Base URL:** Configured via `OLLAMA_BASE_URL` (default `http://localhost:11434`).
- **Default Models:** `nomic-embed-text` (768 dimensions), `gemma3:4b` (chat / answers).
- **Process Isolation:** Ensure the Ollama daemon is running and has pre-pulled the target models before starting backend workers.

---

## 7. Worker Startup, Scaling & Graceful Shutdown

### 7.1 Running the Worker Process
Document parsing, chunking, and embedding generation are processed asynchronously by dedicated workers decoupled from the HTTP API server.

**Starting the worker:**
```bash
# Production compiled JS:
NODE_ENV=production node dist/workers/document-worker.js

# Local TypeScript development:
npm run dev:worker
```

### 7.2 Worker Scalability & Lease Concurrency
- **Lease Mechanism:** Workers claim jobs using atomic `findOneAndUpdate` queries on `processing_jobs` setting a `leaseToken` and `leaseExpiresAt = Date.now() + WORKER_LEASE_TTL_MS` (30s).
- **Concurrency:** Governed by `WORKER_CONCURRENCY` (default: 1 job per worker process).
- **Stale Job Recovery:** A periodic sweeper (`WORKER_STALE_RECOVERY_INTERVAL_MS`, default 60s) recovers orphaned jobs whose leases expired due to unexpected process crashes.
- **Retry Policy:** Exponential backoff (`baseDelay * 2^attempts`) up to `maxAttempts` (default: 3). Terminal failures transition job status to `FAILED`.

### 7.3 Graceful Shutdown Sequence
Both the API server (`src/server.ts`) and the Document Worker (`src/workers/document-worker.ts`) handle `SIGTERM` and `SIGINT` signals with a 10-second bounded drain timeout:

1. **HTTP Server:**
   - Halts accepting new connections (`server.close()`).
   - Closes idle keep-alive connections (`server.closeIdleConnections()`).
   - Waits for active HTTP requests and open SSE conversation streams to complete.
   - Force-closes lingering connections if grace period expires (`server.closeAllConnections()`).
   - Disconnects MongoDB connection cleanly.
2. **Document Worker:**
   - Clears polling timeouts and stale recovery intervals.
   - Awaits active in-flight extraction and embedding jobs up to the grace period.
   - Disconnects database cleanly.

---

## 8. Health, Readiness & Observability Endpoints

The API provides dedicated non-authenticated probes for orchestrators:

### 8.1 Liveness Probe (`GET /api/v1/health`)
- **Purpose:** Verifies that the Node.js event loop is responsive and the HTTP server is serving traffic.
- **External Dependencies:** None (does not query the database).
- **Response:** HTTP 200 OK
  ```json
  {
    "success": true,
    "message": "InsightFlow backend is running",
    "data": {
      "application": "InsightFlow",
      "status": "healthy"
    }
  }
  ```

### 8.2 Readiness Probe (`GET /api/v1/ready`)
- **Purpose:** Verifies that the MongoDB database connection is active (`readyState === 1`) and can execute an administrative ping within 2000ms.
- **Success Response:** HTTP 200 OK
  ```json
  {
    "success": true,
    "message": "InsightFlow backend is ready",
    "data": {
      "application": "InsightFlow",
      "status": "ready",
      "database": "connected"
    }
  }
  ```
- **Failure Response:** HTTP 503 Service Unavailable (if disconnected or ping times out).

---

## 9. Security & Tenant Isolation Verification

1. **Authentication Enforcement:** All endpoints under `/api/v1/documents`, `/api/v1/search`, `/api/v1/answers`, and `/api/v1/conversations` require active Bearer token authentication.
2. **Tenant Isolation:** Every database read, write, search, chunk retrieval, conversation turn, and message is explicitly scoped to `userId: req.user.id`. Cross-tenant document lookups return HTTP 404.
3. **Session Revocation & Rotation:**
   - Refresh tokens are rotated atomically on every `/api/v1/auth/refresh` call.
   - Token reuse triggers instant revocation of the entire session and logs a security alert.
   - Password changes and account deactivations increment `tokenVersion`, invalidating all active sessions immediately.
4. **Data Sanitization:** Passwords hashes (`select: false`), session tokens, storage paths, and secrets are never returned in JSON payloads.
5. **Prompt Injection & Citation Guardrails:**
   - Grounded context assembly wraps retrieved chunk evidence in structural fences (`--- SOURCE [S1] ---`).
   - The LLM is constrained to output structured JSON with explicit `[S1]`, `[S2]` citation references.
   - All citations are verified against the assembled evidence registry; invalid or hallucinated citations are discarded.

---

## 10. Backup and Recovery Considerations

- **MongoDB Backups:** Configure continuous point-in-time recovery (PITR) via MongoDB Atlas or daily snapshots (`mongodump` with `--oplog`) for self-hosted instances.
- **Storage Backups:** If using `STORAGE_PROVIDER=local`, configure volume snapshots synchronized with database backups to avoid metadata/asset desynchronization.
- **Orphan Reconciliation:** If a document is deleted while the storage provider is temporarily unreachable, the document is soft-deleted in MongoDB, preventing any data leaks in retrieval.

---

## 11. Deployment Verification Commands

Run the following quality gates in sequence from `/Users/Devam/InsightFlow/insightflow-backend` to verify release readiness:

```bash
# 1. Execute full unit test suite (566+ passing unit tests)
npm run test:unit

# 2. Verify TypeScript static types for application source
npm run typecheck

# 3. Verify TypeScript static types for test suites
npm run typecheck:tests

# 4. Compile TypeScript source to production JavaScript in dist/
npm run build

# 5. Verify no trailing whitespace or git formatting defects
git diff --check
```

### Verification Against Isolated Test Database
To execute integration tests against an isolated MongoDB instance:
```bash
# Only run against an isolated database ending in _test:
NODE_ENV=test TEST_MONGODB_URI=mongodb://127.0.0.1:27017/insightflow_test npm run test:integration
```

---

## 12. Known Limitations & Operational Caveats

1. **MongoDB Transactions Require Replica Sets:** In local development without a replica set, multi-document transactions will fail. Local MongoDB must be started with `--replSet rs0`.
2. **Local BM25 Index Scope:** The local-first retrieval engine builds an in-memory inverted index over the candidate chunks retrieved from MongoDB. For massive corporate corpora (>100,000 documents per user), Atlas Search or Elasticsearch is recommended over in-memory BM25.
3. **Single Process Worker Scale:** The default `WORKER_CONCURRENCY=1` processes one document extraction at a time per worker instance. For high-throughput ingestion, deploy multiple worker containers.
4. **Ollama Warmup Latency:** Cold-starting local models (e.g. `gemma3:4b`) may incur an initial 3–5 second load latency into VRAM on the first request. Subsequent requests run at native inference speed.
5. **PDF Visual/OCR Extraction:** The extraction engine extracts native textual streams and embedded structural layers from PDFs and DOCX files. Scanned raster-only images without an OCR text layer require an upstream OCR pipeline.
