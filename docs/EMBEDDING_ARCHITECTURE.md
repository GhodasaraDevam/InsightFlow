# InsightFlow — Embedding Pipeline & Vector Storage Architecture (Phase 4.4)

## 1. Executive Overview

Milestone 4.4 introduces the autonomous, versioned, retry-safe vector embedding pipeline for InsightFlow. Building directly upon the foundation of deterministic document extraction (Phase 4.2) and generation-based chunk persistence (Phase 4.3), Phase 4.4 converts persisted text chunks into high-dimensional vector embeddings and stages them in MongoDB Atlas for future semantic retrieval.

```mermaid
flowchart TD
    subgraph ChunkActivation["1. Precedent Phase (Phase 4.3)"]
        ActiveGen[Active ChunkGeneration] --> DocumentPointer[Document.activeChunkGenerationId]
    end

    subgraph EnqueueStage["2. Embedding Job Enqueue"]
        DocumentPointer --> FollowUpJob[jobQueueService.enqueueJob: EMBEDDING]
        FollowUpJob --> JobCollection[(MongoDB: processing_jobs)]
    end

    subgraph WorkerExecution["3. DocumentWorker Daemon"]
        JobCollection --> ClaimJob[claimNextJob: Worker Lease Token + Expiry]
        ClaimJob --> Handler[embeddingJobHandler]
    end

    subgraph PipelineLifecycle["4. Embedding Pipeline Lifecycle"]
        Handler --> FastRecovery{Already Completed Fast-Path?}
        FastRecovery -->|Yes: 8-Point Verification| MarkJobDone[Complete Job: 100%]
        FastRecovery -->|No| CreateStaging[createStagingGeneration: Status STAGING]
        CreateStaging --> FetchChunks[Stream Persisted Chunks in Slices]
        FetchChunks --> PrepInput[prepareChunkForEmbedding: Exact Text + Token Bounds + SHA-256]
        PrepInput --> CallProvider[IEmbeddingProvider: Mock or OpenAI text-embedding-3-small]
        CallProvider --> ValidateVectors[Strict Vector Validation: Finite, Dimensions, Count]
        ValidateVectors --> PersistBatch[persistEmbeddingBatch: Lease-Fenced Transaction]
        PersistBatch --> VerifyCompleteness[Authoritative Completeness & Integrity Verification]
        VerifyCompleteness --> ExecuteCutover[executeCutover: Supersede Prior + Promote ACTIVE + Document CAS]
        ExecuteCutover --> MarkJobDone
    end
```

---

## 2. Embedding Lifecycle & Generation Model

### 2.1 The `EmbeddingGeneration` Model

Rather than storing mutable status flags or embedding records directly on chunks, InsightFlow introduces a dedicated `embedding_generations` collection:

| Field | Type | Description |
| :--- | :--- | :--- |
| `embeddingGenerationId` | `string` | Cryptographically unique UUID (v4) for the generation. |
| `userId` | `ObjectId` | Tenant identifier enforcing strict multitenancy. |
| `documentId` | `ObjectId` | Reference to parent document. |
| `chunkGenerationId` | `string` | Exact UUID of the active source `ChunkGeneration`. |
| `extractionId` | `ObjectId` | Exact lineage to the underlying `DocumentExtraction`. |
| `extractionVersion` | `number` | Extraction version lineage. |
| `embeddingProfileId` | `string` | Immutable profile identifier (`provider:model:dimensions:version`). |
| `provider` | `string` | Embedding provider name (`openai`, `mock`). |
| `model` | `string` | Embedding model identifier (`text-embedding-3-small`). |
| `dimensions` | `number` | Vector dimensionality (1536). |
| `profileVersion` | `string` | Normalization/preparation schema version (`v1`). |
| `status` | `enum` | `'staging'`, `'active'`, `'superseded'`, `'failed'`, `'abandoned'`. |
| `expectedChunkCount` | `number` | Authoritative source chunk count. |
| `stagedEmbeddingCount` | `number` | Monotonically incremented count of staged embeddings. |
| `jobId` | `ObjectId` | ProcessingJob attempting this generation. |
| `leaseToken` | `string` | Active worker lease token. |
| `activatedAt` | `Date` | Timestamp when promoted to `active`. |
| `supersededAt` | `Date` | Timestamp when replaced by a newer generation. |

### 2.2 Lifecycle State Transitions

```
[STAGING] ────(Verify Completeness & Cutover)────► [ACTIVE] ────(New Cutover)────► [SUPERSEDED]
    │                                                   ▲
    └──────────────(Permanent Error)────────────────────┴────────► [FAILED / ABANDONED]
```

- **`STAGING`**: Initial state during batch generation. Embeddings are persisted incrementally under transactional lease fences. Not visible to search.
- **`ACTIVE`**: Authoritatively verified and promoted. Exactly **one** generation can be active per document and embedding profile.
- **`SUPERSEDED`**: Historical generation superseded by a newer model or updated chunk generation. Retained for auditability and zero-downtime rollbacks. Never deleted in Phase 4.4.
- **`FAILED` / `ABANDONED`**: Terminal state if chunk generation changed concurrently or unrecoverable validation failed.

### 2.3 Partial Unique Index Enforcing Single Active Generation

To prevent race conditions, a MongoDB partial unique index guarantees that at most **one** embedding generation is active per document and profile:
```ts
embeddingGenerationSchema.index(
  { documentId: 1, embeddingProfileId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "active" },
  }
);
```

---

## 3. Embedding Profile Identity & Compatibility Rules

An embedding profile identity is an immutable, canonical string:
$$\text{profileId} = \text{provider} : \text{model} : \text{dimensions} : \text{version}$$
*Example:* `openai:text-embedding-3-small:1536:v1`

### 3.1 Compatibility Invariants:
1. **Dimensions**: Different dimension counts cannot be mixed in vector search.
2. **Model Families**: Vectors from `text-embedding-3-small` and `text-embedding-3-large` occupy completely different vector spaces and must never be compared.
3. **Multi-Profile Support**: A document can independently maintain active embedding generations for multiple distinct profiles simultaneously (e.g. `text-embedding-3-small` for fast querying and `text-embedding-3-large` for deep retrieval).

---

## 4. Embedding Provider Abstraction

The provider layer decouples the worker and persistence pipeline from external API SDKs:

```ts
export interface IEmbeddingProvider {
  readonly providerName: string;
  embed(params: EmbeddingInputParams, signal?: AbortSignal): Promise<EmbeddingResult>;
}
```

### 4.1 Implemented Providers:
1. **`OpenAIEmbeddingProvider`**:
   - Official `openai` SDK (`OpenAI.embeddings.create`).
   - Model: `text-embedding-3-small` (1536 dimensions default).
   - Strict output validation: asserts response vector count equals input count, checks vector length matches configured dimensions, validates all coordinates are finite numbers (rejects `NaN`, `Infinity`, `null`, `undefined`), and preserves strict 0..N-1 indexing.
   - Comprehensive error classification:
     - HTTP 429 -> `EmbeddingRateLimitError` (`isRetryable: true`).
     - HTTP 5xx / Network / Timeout -> `EmbeddingTransientError` (`isRetryable: true`).
     - HTTP 400 / 401 / 403 / 404 -> `EmbeddingConfigurationError` (`isPermanent: true`).
2. **`MockEmbeddingProvider`**:
   - Deterministic L2-normalized pseudo-vector generation derived from SHA-256 hash of input text.
   - Zero external network dependencies or API costs for automated test suites.
   - Configurable fault injection for rate limits, transient outages, dimension mismatches, and cancellation.

---

## 5. Dedicated Persistence & Vector Storage (`DocumentEmbedding`)

Vector embeddings are stored in a dedicated `document_embeddings` collection, preventing unbounded document growth in `document_chunks`:

| Field | Type | Description |
| :--- | :--- | :--- |
| `userId` | `ObjectId` | Tenant identity. |
| `documentId` | `ObjectId` | Parent document. |
| `chunkGenerationId` | `string` | Source chunk generation UUID. |
| `embeddingGenerationId` | `string` | Embedding generation UUID. |
| `chunkId` | `ObjectId` | Exact source `DocumentChunk` reference. |
| `chunkIndex` | `number` | Contiguous 0-based chunk index. |
| `embeddingProfileId` | `string` | Profile ID. |
| `embedding` | `[Number]` | Dense float array (1536 dimensions). |
| `inputHash` | `string` | Deterministic SHA-256 hash of `chunk.content + ":" + profileId`. |

### 5.1 Unique Indexes:
- `{ documentId: 1, embeddingGenerationId: 1, chunkIndex: 1 }` (unique: true)
- `{ documentId: 1, chunkGenerationId: 1, embeddingProfileId: 1 }`
- `{ chunkId: 1, embeddingProfileId: 1 }`
- `{ userId: 1, documentId: 1 }` (multitenancy)

---

## 6. MongoDB Atlas Vector Search Index Architecture

### 6.1 Index Specification (`docs/atlas-vector-search-index.json`)
MongoDB Atlas Vector Search operates via Lucene-backed hierarchical navigable small-world (HNSW) graphs.

```json
{
  "name": "vector_index_document_embeddings",
  "database": "insightflow",
  "collectionName": "document_embeddings",
  "type": "vectorSearch",
  "definition": {
    "fields": [
      {
        "type": "vector",
        "path": "embedding",
        "numDimensions": 1536,
        "similarity": "cosine"
      },
      { "type": "filter", "path": "userId" },
      { "type": "filter", "path": "documentId" },
      { "type": "filter", "path": "chunkGenerationId" },
      { "type": "filter", "path": "embeddingGenerationId" },
      { "type": "filter", "path": "embeddingProfileId" }
    ]
  }
}
```

### 6.2 Similarity Metric Rationale
- **`cosine`**: Standard and resilient for text retrieval. Because OpenAI's `text-embedding-3` models output L2-normalized embeddings, cosine similarity is proportional to the dot product while providing mathematical guardrails against slight floating-point magnitude drift.
- **Tenant Filter Fields**: `userId` is indexed as a filter field, ensuring that future `$vectorSearch` queries execute pre-filtered tenant isolation.

---

## 7. Crash Recovery Matrix (Scenarios A through K)

| Scenario | Crash Point | Recovery Behavior | Guarantees Preserved |
| :--- | :--- | :--- | :--- |
| **A** | Before provider request | Re-claimed by sweeper; worker initializes staging generation cleanly. | No partial vectors persisted; generation pinned to active chunk generation. |
| **B** | After provider call before persistence | Re-claimed by sweeper; retries batch persistence. | No uncommitted vectors; provider call re-executed deterministically. |
| **C** | During embedding batch persistence | MongoDB transaction aborts; uncommitted batch rolled back. | 0 partial batch documents committed; staged count remains accurate. |
| **D** | After some batches persisted | Resumes from existing staging generation; skips already persisted chunks via `inputHash` match. | No duplicate embeddings; staged count not inflated; zero redundant API calls. |
| **E** | After all batches persisted, before cutover | Resumes staging generation; count matches `expectedChunkCount`; proceeds directly to verification & cutover. | Zero redundant provider calls; staging promoted cleanly. |
| **F** | Cutover committed, worker crashes before `completeJob` | `checkAlreadyCompletedGeneration` detects `ACTIVE` generation with valid completeness; skips all work. | Job completed at 100%; idempotent recovery. |
| **G** | Worker lease expires, reclaimed by Worker B | Worker A's conditional write fails with `WorkerLeaseLostError`; Worker B claims and finishes. | Split-brain prevented; stale worker cannot commit. |
| **H** | Permanent provider failure (401/400) | `isPermanent: true` halts retry loop immediately; job marked `FAILED`. | Existing active embeddings preserved untouched; no infinite retry storm. |
| **I** | Active chunk generation changes while embedding pending | Worker detects `document.activeChunkGenerationId` mismatch; rejects with `EmbeddingStaleChunkGenerationError`. | Embeddings for stale chunks are never activated. |
| **J** | Different embedding profile requested | Independent `embeddingProfileId` stages and activates alongside existing profile. | Multiple model profiles coexist cleanly without overwriting. |
| **K** | Provider rate limit (HTTP 429) | Caught as retryable; exponential backoff with bounded jitter waits and retries. | Eventual completion without crashing worker daemon. |

---

## 8. Explicitly Deferred Capabilities (Phase 4.5 Boundary)

The following capabilities are deliberately out of scope for Phase 4.4 and reserved for Phase 4.5+:
- Vector retrieval queries (`$vectorSearch`).
- Semantic and hybrid search APIs.
- BM25 keyword search integration.
- Reranking and contextual compression.
- RAG context assembly and LLM response generation.
- User chat endpoints and streaming tokens.

---

## 9. Vector Dimension Compatibility & Multi-Index Deployment Strategy

MongoDB Atlas Vector Search enforces strict vector dimension validation at indexing time:
- **Default Production Profile**: 1536 dimensions using `text-embedding-3-small` (or 1536-dimensional Matryoshka-reduced `text-embedding-3-large`).
- **Index Specification**: `docs/atlas-vector-search-index.json` indexes path `embedding` with `numDimensions: 1536` and cosine similarity. Filter fields `userId`, `documentId`, `chunkGenerationId`, `embeddingGenerationId`, and `embeddingProfileId` ensure strict tenant isolation and exact profile filtering.
- **3072-Dimensional Profiles**: In Atlas Vector Search, storing 3072-dimensional vectors in the field `embedding` while an index is configured for 1536 dimensions will trigger indexing errors. For full-dimension 3072 deployments:
  1. A separate collection (e.g. `document_embeddings_3072`), or
  2. A dedicated vector path (e.g. `embedding_3072`) with a distinct vector index (`vector_index_document_embeddings_3072`),
  must be provisioned.
- **Pre-filtering**: All retrieval queries must filter on `userId` and `embeddingProfileId` before vector similarity scoring to prevent accidental comparison of vectors across incompatible profiles.

---

## 10. Transactional Outbox & Chunk-Cutover-to-Embedding Failure Recovery

To close the crash window between chunk cutover commit and follow-up embedding job enqueueing:
- **Atomicity**: During `chunkPersistenceService.executeCutover()`, an `EmbeddingOutbox` document is written within the exact same replica-set transaction that marks the chunk generation `ACTIVE` and updates `DocumentModel.embeddingStatus = "pending"`.
- **Durable Outbox Schema**:
  - `idempotencyKey`: `${documentId}:${chunkGenerationId}:${embeddingProfileId}` (unique index).
  - `status`: `pending` $\rightarrow$ `dispatched` (or `failed`).
- **Immediate Worker Dispatch**: Following successful cutover commit, the worker calls `embeddingOutboxService.dispatchForChunkGeneration()`, enqueueing the `JobType.EMBEDDING` job with `activeKeySuffix: chunkGenerationId`.
- **Durable Reconciliation Sweeper**: If a worker crashes between transaction commit and enqueueing, `embeddingOutboxService.reconcilePending()` scans for un-dispatched outbox records older than the safety threshold, enqueuing them idempotently and ensuring zero lost embedding jobs without manual intervention.
