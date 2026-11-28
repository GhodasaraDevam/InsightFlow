# Phase 4.10: Cross-Encoder Reranking & Retrieval Evaluation Architecture

## 1. Executive Summary

Phase 4.10 introduces two deeply integrated, high-precision capabilities into the InsightFlow backend:
1. **A Reproducible Retrieval Evaluation Framework**: An independent, deterministic benchmark harness that measures candidate recall, precision, ranking quality (MRR, nDCG@K), and scenario breakdown across Vector, Hybrid (BM25+Vector+RRF), and Reranked configurations.
2. **Provider-Independent Cross-Encoder Reranking Layer**: A modular, bounded reranking pipeline that evaluates joint query-document relevance, re-orders retrieved candidates before context assembly, preserves tenant isolation and document lineage, and maintains strict backward compatibility.

---

## 2. Architecture & Request Lifecycle

```
                                  [ User Request ]
                                         │
                                         ▼
                            [ Search / RAG Controller ]
                                         │
                                         ▼
                               [ RetrievalService ]
                                         │
                    ┌────────────────────┴────────────────────┐
                    ▼                                         ▼
            [ Vector Pipeline ]                      [ Hybrid Pipeline ]
         (Atlas Vector Search)                   (Vector Search + BM25)
                    │                                         │
                    │                                         ▼
                    │                             [ Reciprocal Rank Fusion ]
                    │                                         │
                    │                                         ▼
                    │                          [ Active Generation & Cutover ]
                    │                             (Document Model Validation)
                    └────────────────────┬────────────────────┘
                                         │
                                         ▼
                         [ Validated Candidate Pool ]
                        (Pre-filtered by Tenant & Gen)
                                         │
                                         ▼
                        [ Rerank Flag Enabled? ]
                               /         \
                         YES  /           \  NO (Default)
                             /             \
                            ▼               ▼
                 [ RerankingService ]   [ Standard TopK Slice ]
                 - Candidate Bounding       - score: Cosine or RRF
                   (max candidateLimit)     - rankingMethod: "vector"|"rrf"
                 - Cross-Encoder Provider   - rerankScore: undefined
                   (Cohere / Mock)
                 - Response Validation
                 - Stable Tie-Breaking
                 - Slice to topK
                            │
                            ▼
              [ SearchResultItem Envelope ]
              - score: Original (Cosine / RRF)
              - rerankScore: Additive Cross-Encoder Score
              - rerankRank: 1-based Reranked Order
              - rankingMethod: "rerank"
                            │
                            ▼
           [ Context Assembly / Grounded RAG ]
           - Evidence ordered by highest rerankScore
           - Source [S1] assigned to top reranked candidate
```

### Key Invariants
1. **Candidate Retrieval & Tenant Filtering Run FIRST**: The reranker receives only candidates that have passed active generation resolution, tenant ownership verification (`userId`), document soft-delete filters, and chunk generation matching.
2. **Untrusted Evidence Boundary**: Document chunk text is passed as raw textual data for cross-attention scoring. The reranker never executes prompts, modifies database state, or hallucinates citations.
3. **Score Scale Preservation**: `SearchResultItem.score` retains its native mathematical scale (cosine similarity for vector mode, RRF fused score for hybrid mode). Cross-encoder scores are added exclusively via `rerankScore` [0.0, 1.0].
4. **Deterministic Tie-Breaking**: When rerank scores tie, ordering falls back to:
   1. Original retrieval rank (preserving earlier vector/RRF preference)
   2. Alphabetical `documentId`
   3. Numerical `chunkIndex`
   4. Alphabetical `chunkId`

---

## 3. Provider Abstraction & Model Support

The cross-encoder abstraction is defined in `src/modules/search/reranking/`:

### 3.1 Interface Contract (`IRerankerProvider`)
```typescript
export interface IRerankerProvider {
  readonly providerName: string;
  rerank(request: RerankRequest, signal?: AbortSignal): Promise<RerankResponse>;
}
```

### 3.2 Supported Providers
- **`cohere`** (Production Provider):
  - Direct HTTP client using Node's native `fetch` (no external SDK dependency).
  - Target Endpoint: `POST https://api.cohere.com/v2/rerank` (configurable via `COHERE_BASE_URL`).
  - Supported Models & Generational Comparison:

| Model Identifier | Generation | Native Context | Document Handling & Chunking | Request Doc Limits | Chunk Parameter & Documentation Discrepancy | Score Semantics & Calibration |
| :--- | :---: | :---: | :--- | :--- | :--- | :--- |
| `rerank-v5.0-pro` | Rerank 5<br>*(Oct 2026)* | **32,768 (32k) tokens**<br>*(shared: query + doc)* | `max_tokens_per_doc` defaults to **4,096 tokens**; docs $> \text{limit}$ **truncated** by default.<br>Max configurable value is **undocumented** in v2 specs.<br>Query max: 2,048 tokens. | **10,000 ceiling**<br>*(Recommended: $\le 1,000$ for optimal latency/quality)* | **N/A**<br>*(Chunk constraint does not apply to Rerank 5; governed by 10,000 doc ceiling)* | **Calibrated** $[0.0, 1.0]$.<br>Domain & query consistent.<br>Single global threshold supported. |
| `rerank-v5.0-fast` | Rerank 5<br>*(Oct 2026)* | **32,768 (32k) tokens**<br>*(shared: query + doc)* | `max_tokens_per_doc` defaults to **4,096 tokens**; docs $> \text{limit}$ **truncated** by default.<br>Max configurable value is **undocumented** in v2 specs.<br>Query max: 2,048 tokens. | **10,000 ceiling**<br>*(Recommended: $\le 1,000$ for optimal latency/quality)* | **N/A**<br>*(Chunk constraint does not apply to Rerank 5; governed by 10,000 doc ceiling)* | **Calibrated** $[0.0, 1.0]$.<br>Domain & query consistent.<br>Single global threshold supported. |
| `rerank-v4.0-pro`<br>`rerank-v4.0-fast` | Rerank 4 | **32,768 (32k) tokens**<br>*(shared: query + doc)* | Automatic model-side chunking into segments up to **32,764 tokens** (32k minus 4 reserved special tokens, further shared with query).<br>Max score taken across evaluated chunks. | Recommended: $\le 1,000$<br>*(Vendor docs ambiguous on hard ceiling vs recommendation)* | **Unresolved v2 Discrepancy**:<br>Best Practices cites `max_chunks_per_doc = 1` & $\text{docs} \times \text{chunks} \le 10,000$; v2 API Reference omits parameter; release notes cite `max_tokens_per_doc`.<br>*(v1 historical default was 10)*. | **Uncalibrated** $[0.0, 1.0]$.<br>Batch-relative & query-dependent. |
| `rerank-v3.5`<br>*(Production Default)* | Rerank 3.5 | **4,096 (4k) tokens**<br>*(shared: query + doc)* | Automatic model-side chunking into segments up to **4,093 tokens** (4k minus 3 reserved special tokens, further shared with query).<br>Max score taken across evaluated chunks. | Recommended: $\le 1,000$<br>*(Vendor docs ambiguous on hard ceiling vs recommendation)* | **Unresolved v2 Discrepancy**:<br>Best Practices cites `max_chunks_per_doc = 1` & $\text{docs} \times \text{chunks} \le 10,000$; v2 API Reference omits parameter; release notes cite `max_tokens_per_doc`.<br>*(v1 historical default was 10)*. | **Uncalibrated** $[0.0, 1.0]$.<br>Batch-relative & query-dependent. |
| `rerank-english-v3.0`<br>`rerank-multilingual-v3.0` | Rerank 3.0<br>*(Legacy)* | **4,096 (4k) tokens**<br>*(shared: query + doc)* | Automatic model-side chunking into segments up to **4,093 tokens** (4k minus 3 reserved special tokens, further shared with query).<br>Max score taken across evaluated chunks. | Recommended: $\le 1,000$<br>*(Vendor docs ambiguous on hard ceiling vs recommendation)* | **Unresolved v2 Discrepancy**:<br>Best Practices cites `max_chunks_per_doc = 1` & $\text{docs} \times \text{chunks} \le 10,000$; v2 API Reference omits parameter; release notes cite `max_tokens_per_doc`.<br>*(v1 historical default was 10)*. | **Uncalibrated** $[0.0, 1.0]$.<br>Batch-relative & query-dependent. |

  - **Context Window Capacity vs. API Document Truncation Limits**:
    - *Shared Sequence Context*: The cross-encoder context window is strictly shared between query and document tokens. Query tokens directly consume available sequence budget.
    - *Rerank 5 Pro vs. Fast Context Lengths*: Both `rerank-v5.0-pro` and `rerank-v5.0-fast` feature a native **32,768-token (32k)** sequence context window. Fast's throughput optimization does not reduce its context capacity; both models share the 32k window and both produce calibrated relevance scores.
    - *Rerank 5 Document Truncation & Undocumented Maximum*: In the v2 API, Rerank 5 defaults `max_tokens_per_doc` to **4,096 tokens**. Documents exceeding this value are truncated by default. While users can configure `max_tokens_per_doc`, the **maximum configurable limit is undocumented** in the official v2 API reference and Best Practices documentation.
    - *Earlier Model Reserved Tokens*: For earlier models, effective chunk boundaries reflect reserved special/delimiter tokens: 4 tokens reserved in Rerank 4 ($32,768 - 4 = 32,764$) and 3 tokens reserved in Rerank 3.5/3.0 ($4,096 - 3 = 4,093$). The full native context is never available exclusively for document text because query tokens and reserved delimiter tokens also consume the budget.
  - **Analysis of the v2 `max_chunks_per_doc` Documentation Discrepancy**:
    - 1. *Model-Side Chunking vs. Caller-Configurable API Parameters*: Earlier cross-encoder models support automatic internal chunking (scoring multiple segments and aggregating via maximum score). However, the exact caller-facing API request parameter mechanism governing this behavior in v2 is subject to direct vendor documentation conflict.
    - 2. *Inconsistent Official Vendor Documentation*:
      - The **Cohere Rerank Best Practices guide** (`https://docs.cohere.com/docs/reranking-best-practices`) describes `max_chunks_per_doc = 1` for earlier models and documents the total-chunk constraint $\text{len(documents)} \times \text{max\_chunks\_per\_doc} \le 10,000$.
      - The official **Cohere v2 API Reference** (`https://docs.cohere.com/reference/rerank`) documents `max_tokens_per_doc` and does *not* include `max_chunks_per_doc` in its request schema.
      - Cohere's **Rerank 3.5 Release Notes** (`https://docs.cohere.com/changelog/rerank-v3.5`) explicitly state that the v2 API replaced `max_chunks_per_doc` with `max_tokens_per_doc`.
    - 3. *Discrepancy Treatment*: Because official Cohere documentation is internally contradictory, the caller-configurable parameter behavior for earlier models under v2 must be treated as **unresolved** pending official vendor clarification. We do not claim that v2 confirmed a migration default of 10 to 1 as an established API fact.
    - 4. *Historical v1 API Baseline*: In the legacy v1 API (`POST /v1/rerank`), `max_chunks_per_doc` was an officially documented parameter with a default of 10.
    - 5. *Rerank 5 Ceiling Independence*: The $\text{documents} \times \text{max\_chunks\_per\_doc} \le 10,000$ chunk constraint does **not** apply to Rerank 5. Rerank 5 is governed by a separate documented request ceiling of 10,000 documents.
  - **InsightFlow Architectural Bounds & Invariants**:
    - *Candidate Passage Bounds*: InsightFlow documents are pre-chunked semantically at ingestion (~1,200 characters / ~350 tokens) and candidate passages are bounded at 4,000 characters (~1,000 tokens), remaining well below 4,096 tokens regardless of model.
    - *Omission of Ambiguous Parameters*: Outgoing `/v2/rerank` requests in `CohereRerankerProvider` intentionally omit both `max_tokens_per_doc` and `max_chunks_per_doc`, ensuring requests avoid schema errors while allowing provider defaults to govern safely.
    - *Application Guardrail*: `CohereRerankerProvider` enforces a hard application guardrail of **1,000 candidates**, adhering to Cohere's official recommendation for optimal latency and relevance across all model families.
  - **Score Semantics & Calibration**:
    - **Rerank 5 (`rerank-v5.0-pro`, `rerank-v5.0-fast`)**: Relevance scores are officially documented as **calibrated** and consistent across queries and domains, enabling a single global threshold for document filtering, routing, and insufficient-evidence gating.
    - **Previous Generations (`rerank-v4.0`, `rerank-v3.5`, v3.0)**: Relevance scores are normalized to $[0.0, 1.0]$, but are batch-relative and uncalibrated across disparate domains.
    - **Cross-Generation Comparability**: Scores are **not** interchangeable across model generations (e.g. 0.8 on v3.5 does not correspond to 0.8 on v5.0).
    - **Application Calibration**: For InsightFlow context assembly, all threshold defaults remain baseline estimates that must be empirically calibrated on InsightFlow's domain-specific retrieval dataset.
  - **Security**: `COHERE_API_KEY` is injected via `Authorization: Bearer <KEY>` and redacted in all error handling.
- **`mock`** (Deterministic Testing & Evaluation Provider):
  - In-memory deterministic pseudo cross-encoder evaluating token coverage and phrase co-occurrence.
  - Supports test hooks for latency simulation, abort signals, and simulated malformed output modes.

### 3.3 Factory Dispatch (`getRerankerProvider`)
Resolves providers based on `env.RERANKER_PROVIDER` (`"cohere"` or `"mock"`). Allows custom provider registration via `registerRerankerProvider` and teardown via `resetRerankerProviders`.

---

## 4. Failure Handling & Fallback Policies

Configured via `env.RERANKER_FAILURE_POLICY` (`"fail"` or `"fallback"`):

| Failure Policy | Provider Error Behavior | Response Diagnostics |
| :--- | :--- | :--- |
| **`fail`** (Default) | Throws sanitized `RerankerError` (HTTP 502/503/504) | Request aborts immediately; no ungrounded data returned. |
| **`fallback`** | Returns original un-reranked candidates sliced to `topK` | `rerankApplied: false`, `diagnostics.fallbackUsed: true`, `error: string` |

> [!IMPORTANT]
> Hybrid retrieval's **no-silent-fallback** rule remains intact: If either the vector search or lexical search channel fails during candidate generation, hybrid retrieval fails immediately before the reranker is ever invoked.

---

## 5. Configuration & Environment Variables

| Variable | Type | Default | Description |
| :--- | :---: | :---: | :--- |
| `RERANKER_ENABLED` | boolean | `false` | Global feature flag for reranking. |
| `RERANKER_PROVIDER` | `"cohere" \| "mock"` | `"mock"` | Active reranker provider. |
| `RERANKER_MODEL` | string | `"rerank-v3.5"` | Target cross-encoder model identifier. |
| `RERANKER_CANDIDATE_LIMIT` | number | `20` | Max candidate pool retrieved before reranking. |
| `RERANKER_TIMEOUT_MS` | number | `10000` | HTTP request timeout for reranker provider calls. |
| `RERANKER_FAILURE_POLICY` | `"fail" \| "fallback"` | `"fail"` | Failure behavior on provider error. |
| `COHERE_API_KEY` | string | `undefined` | Cohere API key (optional in test/mock mode). |
| `COHERE_BASE_URL` | string | `https://api.cohere.com/v2/rerank` | Cohere Rerank API endpoint. |

---

## 6. API Usage & Example Requests

### 6.1 Vector Retrieval Without Reranking (Default)
```http
POST /api/v1/search
Content-Type: application/json
Authorization: Bearer <TOKEN>

{
  "query": "cloud uptime SLA commitments",
  "mode": "vector",
  "topK": 5,
  "minScore": 0.65
}
```

### 6.2 Hybrid Retrieval Without Reranking
```http
POST /api/v1/search
Content-Type: application/json
Authorization: Bearer <TOKEN>

{
  "query": "SOC2-2026-Q1 audit compliance certification",
  "mode": "hybrid",
  "topK": 5
}
```
*(Note: `minScore` is strictly rejected in hybrid mode).*

### 6.3 Vector Retrieval With Reranking
```http
POST /api/v1/search
Content-Type: application/json
Authorization: Bearer <TOKEN>

{
  "query": "cryptographic certificate revocation using OCSP",
  "mode": "vector",
  "rerank": true,
  "topK": 5
}
```

### 6.4 Hybrid Retrieval With Reranking
```http
POST /api/v1/search
Content-Type: application/json
Authorization: Bearer <TOKEN>

{
  "query": "service credit calculation for monthly downtime",
  "mode": "hybrid",
  "rerank": true,
  "topK": 5
}
```

### Sample Search Result Item (Reranked)
```json
{
  "chunkId": "654c1b2e8a1b2c3d4e5f6789",
  "documentId": "654c1b2e8a1b2c3d4e5f6780",
  "documentName": "Cloud Platform Master Service Agreement.pdf",
  "chunkIndex": 1,
  "text": "If Monthly Uptime falls below 99.95%, customer is eligible for Service Credits...",
  "score": 0.032787,
  "rerankScore": 0.984215,
  "rerankRank": 1,
  "rankingMethod": "rerank",
  "chunkGenerationId": "chunk-gen-1700000000",
  "embeddingGenerationId": "emb-gen-1700000000",
  "embeddingProfileId": "text-embedding-3-small",
  "pageStart": 2,
  "pageEnd": 2,
  "section": "Section 3.2",
  "heading": "Service Credit Calculation Table"
}
```

---

## 7. Retrieval Evaluation Framework

Located in `src/modules/search/evaluation/`:

### 7.1 Synthetic Evaluation Dataset (`v1.0.0`)
A versioned, deterministic benchmark fixture covering 8 distinct scenarios:
1. `exact_terminology`: Cryptographic ciphers (e.g., "AES-256-GCM").
2. `semantic_paraphrased`: SLA downtime reimbursement without using exact keyword "SLA".
3. `technical_terminology`: Multi-acronym network protocols (mTLS, TLS 1.3, OCSP, CRL).
4. `contextual_understanding`: Remote worker asset recovery upon contract termination.
5. `multiple_relevant_chunks`: Answer spans multiple distinct chunks.
6. `lexical_helps`: Queries with rare alphanumeric codes (e.g., "SOC2-2026-Q1").
7. `vector_helps`: Conceptual search with no exact keyword overlap.
8. `no_relevant_chunks`: Out-of-corpus query testing zero-match safety.

### 7.2 Metric Definitions & Aggregation Integrity
- **Recall@K**: Proportion of known relevant documents retrieved within the top K results.
  - *Zero-Relevant Handling:* When a query has 0 known relevant items, Recall is mathematically undefined ($0/0$). It returns `null` and is strictly excluded from macro Recall@K averages to prevent artificial score inflation.
- **Precision@K**: Proportion of top K results that are relevant ($\frac{|\text{Relevant} \cap \text{TopK}|}{K}$). Always divides by the requested budget $K$, even when fewer than $K$ items are returned.
- **MRR (Mean Reciprocal Rank)**: Reciprocal of the rank position of the first relevant result ($\frac{1}{\text{rank}_1}$, 1-based). Queries with no relevant items returned contribute $0.0$.
- **nDCG@K (Normalized Discounted Cumulative Gain)**: Graded relevance ranking metric evaluating whether higher-graded items appear above lower-graded items:
  $$\text{DCG@K} = \sum_{i=1}^K \frac{2^{\text{rel}_i} - 1}{\log_2(i + 1)}, \quad \text{nDCG@K} = \frac{\text{DCG@K}}{\text{IDCG@K}}$$
  When $\text{IDCG}=0$ (no relevant items), returns `null` and is excluded from macro nDCG@K averages.
- **Candidate Recall**: Proportion of relevant items present anywhere in the initial candidate pool before final topK or reranking. Exposes whether relevant items were ever retrieved. Zero-relevant queries return `null` and are excluded from macro Candidate Recall averages.

### 7.3 Benchmark Execution CLI
```bash
npm run evaluate:retrieval
```

### 7.4 Benchmark Results (Synthetic Fixture v1.0.0 — Mock Evaluation)

> [!NOTE]
> These results are measured strictly within the in-memory synthetic fixture using the deterministic mock cross-encoder. They demonstrate the mechanical correctness and relative sensitivity of the evaluation harness across the 8 test scenarios, not the empirical performance of live Cohere models or live MongoDB Atlas clusters.

```
Query Scope: Total: 10 | Evaluable (|R| > 0): 9 | Zero-Relevant (|R| = 0): 1 (excluded from macro recall/nDCG)

| Metric | Vector Baseline | Hybrid (BM25+Vector) | Vector + Rerank | Hybrid + Rerank |
| :--- | :---: | :---: | :---: | :---: |
| **MRR (Evaluable)** | 0.9444 | 1.0000 | 1.0000 | 1.0000 |
| **nDCG@5 (Evaluable)** | 0.9561 | 0.9981 | 0.9981 | 0.9981 |
| **Recall@5 (Evaluable)** | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| **Precision@5 (Evaluable)** | 0.2444 | 0.2444 | 0.2444 | 0.2444 |
| **Candidate Recall (Evaluable)** | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
```

#### Observations from Empirical Results:
1. **Lexical/Code Query Boost**: In the `lexical_helps` scenario (`SOC2-2026-Q1`), the pure vector baseline achieves an MRR of 0.500 (distractor security chunk ranked first). Hybrid retrieval achieves 1.000 (BM25 token weight), and Vector + Rerank achieves 1.000 (cross-encoder elevates exact code match).
2. **Evaluable Macro Aggregation**: Excluding the out-of-corpus zero-relevant query from macro Recall and nDCG maintains mathematical integrity ($0/0$ is undefined, not 1.0).
3. **Candidate Boundary Reality**: The reranker cannot recover relevant chunks that were never retrieved in candidate generation. Candidate recall must be high for reranking to succeed.

---

## 8. Performance, Cost & Latency Considerations (Unverified Planning Estimates)

> [!WARNING]
> The figures below are theoretical planning estimates and budget models based on vendor documentation. They have NOT been verified in live production against a provisioned Atlas cluster or production Cohere API keys.

1. **Theoretical Latency Budget**:
   - Vector retrieval: ~15–40ms (estimated single-digit to low double-digit ms on provisioned M10+ Atlas cluster).
   - BM25 retrieval: ~10–30ms (estimated Atlas Search Lucene query latency).
   - Cohere Rerank API (v3.5 / v5.0): ~80–150ms for 20 candidates over public HTTPS.
   - Total latency with reranking: ~120–220ms (estimated end-to-end).
2. **Application Candidate Bounds**:
   - The candidate pool sent to the reranker is strictly bounded by `env.RERANKER_CANDIDATE_LIMIT` (default 20, max recommended 50).
   - Candidate passage text is bounded at 4,000 characters per document passage.
   - This bound exists strictly as an **application-side computational, memory, and network latency guardrail**.
3. **Provider-Side Limits & Document Chunking**:
   - **Request Document Limits & Recommendations:** Rerank 5 supports a request ceiling of up to 10,000 documents, but Cohere's official documentation explicitly recommends sending **$\le 1,000$ documents** per request for optimal latency and relevance performance. For earlier models (Rerank 4, 3.5, 3.0), vendor documentation is ambiguous between treating 1,000 documents as an operational best-practice recommendation or an API ceiling.
   - **Model Context vs. API v2 Truncation/Chunking:**
     - Both **`rerank-v5.0-pro`** and **`rerank-v5.0-fast`** support a native **32,768-token (32k)** sequence context window shared between query and document. Under the v2 API, the `max_tokens_per_doc` parameter defaults to **4,096 tokens** (truncating longer documents by default). The maximum configurable value for `max_tokens_per_doc` is **undocumented** in official v2 specifications.
     - Both Rerank 5 variants produce **calibrated relevance scores**; score calibration is distinct from context length.
     - For **Rerank 4**, documents exceeding context are automatically split into chunks of up to **32,764 tokens** (32k minus 4 reserved special tokens, further shared with query).
     - For **Rerank 3.5 and 3.0**, documents exceeding context are automatically split into chunks of up to **4,093 tokens** (4k minus 3 reserved special tokens, further shared with query).
     - **v2 Parameter Discrepancy**: The Best Practices page cites `max_chunks_per_doc = 1` and $\text{docs} \times \text{chunks} \le 10,000$ for earlier models, whereas the v2 API Reference omits `max_chunks_per_doc` and release notes state it was replaced by `max_tokens_per_doc`. This caller-facing parameter behavior remains unresolved vendor-side. The chunk constraint does not apply to Rerank 5.
   - **Semantic Pre-Chunking in InsightFlow:** Documents in InsightFlow are pre-chunked semantically (at ~1,200 characters / ~350 tokens) during ingestion, well below all model limits and defaults (4,096 tokens on v3.5, 32,768 on v5/v4). In addition, candidate passage text is bounded at 4,000 characters (~1,000 tokens), preventing unexpected provider-side truncation or multi-chunk inflation.
   - **Application Guardrail:** `CohereRerankerProvider` enforces a hard candidate limit of 1,000 documents to guarantee compliance with Cohere's performance recommendations across all models and avoid latency degradation.
4. **Billing, Search Units & Cost Metering**:
   - **Public Pricing Page Search Unit Definition:** Cohere's public pricing page (`https://cohere.com/pricing`) historically defines a Search Unit as covering up to 100 documents. If a document (including query) exceeds 500 tokens, it is divided into multiple 500-token chunks, each counting toward the 100-document limit.
   - **Modern Models & Platform Variation:** For newer models (Rerank 5) and managed cloud deployments (AWS Bedrock, Microsoft Azure, Google Cloud Vertex AI), billing often employs different structures (such as per-million input tokens or custom search unit terms). Public pricing documentation does not specify a universal billing formula that applies across all models, regions, and private enterprise agreements.
   - **Application Guardrail Distinction:** Setting an application candidate limit such as `RERANKER_CANDIDATE_LIMIT=20` is solely an application latency, compute, and memory guardrail. It does NOT guarantee a specific billing unit count. Exact costs must be verified directly against the organization's active Cohere contract or cloud marketplace pricing schedule.
5. **Score Calibration & Uncalibrated Threshold Notice**:
   - Rerank 5 provides calibrated relevance scores consistent across domains, whereas earlier models (Rerank 4, 3.5, 3.0) provide uncalibrated, batch-relative scores.
   - Default thresholds (`minScore = 0.65`, optional `minRerankScore`, `minRrfScore`) are uncalibrated reference defaults. They must be validated against labeled real-world enterprise domain data prior to production gating.
