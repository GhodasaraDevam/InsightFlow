# InsightFlow — Phase 4.9: Hybrid Retrieval Architecture (BM25 + Vector Search + RRF)

## 1. Overview & Objective

Phase 4.9 introduces production-oriented **Hybrid Retrieval** into InsightFlow by pairing dense semantic vector search (MongoDB Atlas Vector Search) with sparse lexical keyword retrieval (MongoDB Atlas Search BM25) and combining their ranked candidate sets using **Reciprocal Rank Fusion (RRF)**.

While dense vector search excels at high-level semantic questions (e.g. *"What happens if either party terminates the agreement?"*), keyword and lexical search excel at exact terms, specific identifiers, and phrasing (e.g. *"Section 8.2 termination clause"*, legal definitions, company names, product IDs, technical identifiers). Hybrid retrieval combines both channels to provide robust, high-recall, high-precision retrieval across diverse query modalities.

Hybrid retrieval extends the existing Phase 4.5 vector search pipeline safely, without breaking existing vector-only callers or relaxing tenant isolation or lineage safeguards.

---

## 2. End-to-End Hybrid Architecture

```
User Query (e.g. "Section 8.2 termination notice requirements")
                           |
                           v
        Active Document & Generation Resolution
       (Tenant Check, Lineage Match, Active Status)
                           |
            +--------------+--------------+
            |                             |
            v                             v
   Dense Semantic Channel         Sparse Lexical Channel
   - Generate Query Embedding     - Atlas Search ($search)
   - Atlas Vector Search ($vectorSearch) - BM25 Lucene text score on 'content'
   - Pre-filter: userId, docId,   - Pre-filter: userId, docId,
     chunkGenId, embGenId, profileId generationId (active chunk generation)
   - Secure Joins: embGen, doc    - Secure Joins: chunkGen, doc
   - Score: vectorSearchScore     - Score: searchScore
            |                             |
            v                             v
  Ranked Vector Candidates       Ranked Lexical Candidates
            |                             |
            +--------------+--------------+
                           |
                           v
              Reciprocal Rank Fusion (RRF)
              - 1-based channel ranks
              - Formula: RRF(d) = sum 1 / (k + rank_c(d))
              - Deduplicate by authoritative chunkId
              - Deterministic tie-breaking (docId, chunkIndex, chunkId)
                           |
                           v
            Post-Fusion Authoritative Validation
            - Verify document ownership & soft deletion (DocumentModel)
            - Verify active chunk generation match
            - Eliminate cutover race artifacts
                           |
                           v
              Top-K Ranked Hybrid Results
                           |
                           v
                 Downstream RAG Pipeline
          (Grounded Answer / Conversation RAG)
```

---

## 3. MongoDB Atlas Search Index Definition

Lexical retrieval relies on a dedicated Lucene-based Atlas Search index provisioned on the `document_chunks` collection.

### 3.1 Version-Controlled Definition (`docs/atlas-search-index.json`)

```json
{
  "name": "search_index_document_chunks",
  "database": "insightflow",
  "collectionName": "document_chunks",
  "mappings": {
    "dynamic": false,
    "fields": {
      "content": {
        "type": "string",
        "analyzer": "lucene.standard",
        "multi": {
          "keyword": {
            "type": "string",
            "analyzer": "lucene.keyword"
          }
        }
      },
      "userId": {
        "type": "objectId"
      },
      "documentId": {
        "type": "objectId"
      },
      "generationId": {
        "type": "token"
      }
    }
  }
}
```

### 3.2 Index Field Mapping Justification

1. **`content` (`type: "string", analyzer: "lucene.standard"`)**:
   - The actual persisted text field of `DocumentChunk`.
   - Tokenizes standard English prose, strips common punctuation, and computes term frequency / inverse document frequency (TF/IDF) under Okapi BM25 scoring.
   - Includes a `keyword` sub-field for exact phrase searches if needed.
2. **`userId` (`type: "objectId"`)**:
   - Matches the BSON ObjectId type of tenant ownership in MongoDB.
   - Allows strict `$search.compound.filter` pre-filtering using `{ "equals": { "path": "userId", "value": <userObjectId> } }`.
3. **`documentId` (`type: "objectId"`)**:
   - Allows exact scoping to user-specified document(s) using `{ "equals": ... }` (single) or `{ "in": ... }` (multi-document).
4. **`generationId` (`type: "token"`)**:
   - String identifier corresponding to the active chunk generation.
   - Indexed as an exact `token` (non-analyzed, exact match), enabling pre-filtering to the active chunk generation so superseded or staging chunks are ignored prior to scoring.

### 3.3 Provisioning Instructions (Atlas UI / mongosh)

> **Important**: Application code and CI test suites never execute live index creation or modification. Indexes are managed out-of-band via Atlas Admin API, CLI, or UI.

#### Option A: Atlas Web Console
1. Navigate to **Atlas Console** > **Search** > **Create Search Index**.
2. Select **Atlas Search** (JSON Editor).
3. Select database `insightflow` and collection `document_chunks`.
4. Paste the JSON from `docs/atlas-search-index.json`.
5. Set index name to `search_index_document_chunks` and click **Create Search Index**.

#### Option B: Atlas CLI / mongosh
```bash
atlas clusters search indexes create --clusterName <ClusterName> --file docs/atlas-search-index.json
```

---

## 4. Lexical BM25 Retrieval Pipeline

The pipeline is authored in `src/modules/search/lexical-search.service.ts`:

```typescript
const pipeline: PipelineStage[] = [
  // 1. Core Atlas Search stage with BM25 scoring
  {
    $search: {
      index: indexName,
      compound: {
        must: [
          {
            text: {
              query: query.trim(),
              path: "content",
            },
          },
        ],
        filter: [
          { equals: { path: "userId", value: filter.userId } },
          // optional documentId filter (equals / in)
          // optional generationId filter (equals / in)
        ],
      },
    },
  },

  // 2. Attach BM25 search score
  { $set: { score: { $meta: "searchScore" } } },

  // 3. Limit candidates before joins
  { $limit: limit },

  // 4. Authoritative active chunk generation join
  {
    $lookup: {
      from: "chunk_generations",
      let: { cgId: "$generationId", dId: "$documentId", uId: "$userId" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$generationId", "$$cgId"] },
                { $eq: ["$documentId", "$$dId"] },
                { $eq: ["$userId", "$$uId"] },
                { $eq: ["$status", "active"] },
              ],
            },
          },
        },
      ],
      as: "activeChunkGen",
    },
  },
  { $unwind: { path: "$activeChunkGen", preserveNullAndEmptyArrays: false } },

  // 5. Authoritative document join (tenancy, active generation, soft-deletion)
  {
    $lookup: {
      from: "documents",
      let: { dId: "$documentId", uId: "$userId", cgId: "$generationId" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$_id", "$$dId"] },
                { $eq: ["$userId", "$$uId"] },
                { $eq: ["$isDeleted", false] },
                { $eq: ["$activeChunkGenerationId", "$$cgId"] },
              ],
            },
          },
        },
      ],
      as: "doc",
    },
  },
  { $unwind: { path: "$doc", preserveNullAndEmptyArrays: false } },
  { $match: { "doc.isDeleted": false } },

  // 6. Deterministic tie-breaking sort
  { $sort: { score: -1, documentId: 1, chunkIndex: 1, _id: 1 } },

  // 7. Safe projection
  {
    $project: {
      _id: 1,
      documentId: 1,
      generationId: 1,
      chunkIndex: 1,
      content: 1,
      pageStart: 1,
      pageEnd: 1,
      pageNumber: 1,
      metadata: 1,
      score: 1,
      doc: 1,
    },
  },
];
```

---

## 5. Reciprocal Rank Fusion (RRF)

### 5.1 Math and Formula

Rather than attempting to linearly calibrate disparate score distributions (cosine similarity $\in [0, 1]$ versus BM25 scores $\in [0, \infty)$), RRF relies purely on candidate rankings:

$$\text{RRF}(d) = \sum_{c \in C} \frac{1}{k + \text{rank}_c(d)}$$

Where:
- $d$: candidate document chunk.
- $C = \{\text{vector}, \text{lexical}\}$: set of retrieval channels.
- $\text{rank}_c(d)$: 1-based ordinal rank of candidate $d$ in channel $c$ ($1, 2, \dots, N_c$).
- $k$: rank smoothing constant (default $k = 60$).

### 5.2 Numerical Example

Assume $k = 60$:

| Candidate Chunk | Vector Rank | Lexical Rank | Vector Contrib $\frac{1}{60 + r_v}$ | Lexical Contrib $\frac{1}{60 + r_l}$ | Fused RRF Score | Final Rank |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Chunk A** (Present in both) | 1 | 2 | $\frac{1}{61} \approx 0.016393$ | $\frac{1}{62} \approx 0.016129$ | **$0.032522$** | **1** |
| **Chunk B** (Lexical only) | — | 1 | $0$ | $\frac{1}{61} \approx 0.016393$ | **$0.016393$** | **2** |
| **Chunk C** (Vector only) | 2 | — | $\frac{1}{62} \approx 0.016129$ | $0$ | **$0.016129$** | **3** |
| **Chunk D** (Vector only) | 3 | — | $\frac{1}{63} \approx 0.015873$ | $0$ | **$0.015873$** | **4** |

Candidates appearing in both retrieval lists receive compounding reciprocal score contributions, elevating them above single-channel results of comparable rank. However, dual-channel candidates do **not** unconditionally outrank all single-channel candidates: for instance, a high-confidence Rank 1 single-channel match ($\text{score} = \frac{1}{61} \approx 0.016393$) strictly outranks a deep Rank 70 dual-channel match ($\text{score} = \frac{1}{130} + \frac{1}{130} = \frac{2}{130} \approx 0.015385$). This mathematical property protects high-precision primary matches from being overwhelmed by low-quality dual-channel noise.

### 5.3 Deterministic Tie-Breaking
When two candidates possess identical fused RRF scores, deterministic tie-breaking ensures 100% reproducible ordering:
1. `documentId` ascending (lexicographical)
2. `chunkIndex` ascending (numerical)
3. `chunkId` ascending (lexicographical)

---

## 6. Candidate Validation & Security

Security and isolation are never compromised to maximize recall:

1. **Pre-Query Active Generation Resolution (`ActiveGenerationResolverService`)**:
   - Verifies tenant owns all target documents.
   - Verifies every document has an active chunk generation and active embedding generation for the target profile.
   - Validates dimensions (1536d) against profile and Atlas index.
2. **Channel-Level Pre-Filtering**:
   - Both `$vectorSearch` and `$search` enforce `userId: userObjectId`, `documentId: targetDocIds`, and active generation IDs in the primary index filter.
3. **Channel-Level Authoritative Database Joins**:
   - Vector pipeline joins `embedding_generations`, `document_chunks`, and `documents`.
   - Lexical pipeline joins `chunk_generations` and `documents`.
   - Both stages enforce `status: "active"` and `isDeleted: false`.
4. **Post-Fusion Race-Condition Validation**:
   - Inspects live `DocumentModel` records immediately prior to final result assembly.
   - If a document was soft-deleted (`isDeleted: true`) or completed a cutover to a new generation (`activeChunkGenerationId !== candidate.chunkGenerationId`) during retrieval execution, the candidate chunk is discarded.
5. **No Data Leakage**:
   - Vector embeddings, input hashes, storage keys, signed URLs, and internal lease tokens are stripped from all API outputs.

---

## 7. Search API & Backward Compatibility

### 7.1 Endpoints
- `POST /api/v1/search` (Standard multi-mode search)
- `POST /api/v1/search/semantic` (Backward-compatible alias)

### 7.2 Request Schema (`SemanticSearchParams`)
```json
{
  "query": "Section 8.2 termination notice requirements",
  "mode": "hybrid",
  "documentIds": ["653a1f8e2b9c4d001e8a9f12"],
  "topK": 5,
  "profileId": "text-embedding-3-small:1536:v1"
}
```

- `mode`: Optional enum (`"vector"` | `"hybrid"`). Defaults to `"vector"`.
- `minScore`: Supported **exclusively** in vector retrieval (`mode: "vector"`). Specifies a minimum cosine similarity threshold in the range `[0.0, 1.0]`. If `minScore` is provided in hybrid mode (`mode: "hybrid"`), the request is rejected with an HTTP 400 validation error to prevent confusing vector cosine similarity with RRF rank fusion scores.
- Requests omitting `mode` execute pure vector search with identical behavior and latency to Phase 4.5.
- Requests with `mode: "hybrid"` execute vector + BM25 + RRF.

### 7.3 Response Schema (`SemanticSearchResponse`) & Score Semantics
```json
{
  "success": true,
  "message": "Hybrid search completed successfully",
  "data": {
    "query": "Section 8.2 termination notice requirements",
    "total": 3,
    "results": [
      {
        "chunkId": "653a1f8e2b9c4d001e8a9f30",
        "documentId": "653a1f8e2b9c4d001e8a9f12",
        "documentName": "Master Services Agreement.pdf",
        "chunkIndex": 8,
        "text": "Section 8.2: Notice of Termination. Either party may terminate...",
        "pageStart": 12,
        "pageEnd": 12,
        "section": "Article 8",
        "heading": "Termination",
        "score": 0.032522,
        "chunkGenerationId": "chunk-gen-1731580000",
        "embeddingGenerationId": "emb-gen-1731580000",
        "embeddingProfileId": "text-embedding-3-small:1536:v1"
      }
    ]
  }
}
```

#### Score Semantics by Mode:
- **Vector Mode (`mode: "vector"`)**: `score` represents normalized cosine similarity in the range `[0.0, 1.0]`. Higher scores indicate greater semantic similarity.
- **Hybrid Mode (`mode: "hybrid"`)**: `score` represents the Reciprocal Rank Fusion (RRF) fused score $\sum \frac{1}{k + \text{rank}}$. Higher scores indicate higher fused rank priority across the retrieval channels.
- **Comparability Invariant**: Vector cosine similarity scores and RRF fused scores operate on fundamentally different mathematical foundations. They are **not directly comparable** and must not be treated as interchangeable.
  "success": true,
  "message": "Hybrid search completed successfully",
  "data": {
    "query": "Section 8.2 termination notice requirements",
    "total": 3,
    "results": [
      {
        "chunkId": "653a1f8e2b9c4d001e8a9f30",
        "documentId": "653a1f8e2b9c4d001e8a9f12",
        "documentName": "Master Services Agreement.pdf",
        "chunkIndex": 8,
        "text": "Section 8.2: Notice of Termination. Either party may terminate...",
        "pageStart": 12,
        "pageEnd": 12,
        "section": "Article 8",
        "heading": "Termination",
        "score": 0.032522,
        "chunkGenerationId": "chunk-gen-1731580000",
        "embeddingGenerationId": "emb-gen-1731580000",
        "embeddingProfileId": "text-embedding-3-small:1536:v1"
      }
    ]
  }
}
```

### 7.4 Failure Policy
In hybrid mode, if either retrieval channel fails (e.g. Atlas Search index missing, vector index missing, or database network failure), the request **fails explicitly** with an appropriate error (e.g. HTTP 503 `AtlasSearchIndexNotFoundError` or HTTP 500 `AtlasSearchExecutionError`). The system **never silently degrades** to single-channel retrieval while presenting results as hybrid.

---

## 8. Configuration Reference

| Environment Variable | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `ATLAS_SEARCH_INDEX_NAME` | string | `"search_index_document_chunks"` | Name of Atlas Search index on `document_chunks` |
| `ATLAS_VECTOR_SEARCH_INDEX_NAME` | string | `"vector_index_document_embeddings"` | Name of Atlas Vector Search index |
| `ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS` | number | `1536` | Vector embedding dimension |
| `RETRIEVAL_DEFAULT_TOP_K` | number | `5` | Default number of returned chunks |
| `RETRIEVAL_MAX_TOP_K` | number | `50` | Maximum allowable `topK` |
| `RETRIEVAL_VECTOR_CANDIDATE_LIMIT` | number | `50` | Channel candidate limit for vector retrieval |
| `RETRIEVAL_LEXICAL_CANDIDATE_LIMIT` | number | `50` | Channel candidate limit for lexical retrieval |
| `RETRIEVAL_RRF_K` | number | `60` | Reciprocal rank fusion smoothing parameter $k$ |
| `RETRIEVAL_MAX_QUERY_CHARS` | number | `2000` | Maximum character length for user query |
| `RETRIEVAL_MAX_DOCUMENTS` | number | `50` | Maximum document scope limit |

---

## 9. Local Verification & Testing

### 9.1 Unit & Integration Test Commands
```bash
# 1. Pure RRF unit tests
NODE_ENV=test npx tsx --test tests/rrf.test.ts

# 2. BM25 pipeline & service tests
NODE_ENV=test npx tsx --test tests/bm25-search.test.ts

# 3. Hybrid retrieval integration tests
NODE_ENV=test npx tsx --test tests/hybrid-retrieval.test.ts

# 4. Search API endpoint tests
NODE_ENV=test npx tsx --test tests/semantic-search-api.test.ts

# 5. Typechecks
npm run typecheck
npm run typecheck:tests

# 6. Production build
npm run build
```

---

## 10. Known Limitations & Deferred Items
- **Cross-Encoder Reranking**: Deferred to Phase 4.10.
- **Query Expansion via LLM**: Deferred to subsequent enhancement phases.
- **Live Atlas Search Index Provisioning**: Atlas Search indexes require provisioning on MongoDB Atlas clusters; local standalone MongoDB instances do not support `$search` or `$vectorSearch` without Atlas or Atlas CLI local deployment.
