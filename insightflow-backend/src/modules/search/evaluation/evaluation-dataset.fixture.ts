/**
 * Versioned Synthetic Retrieval Evaluation Dataset (v1.0.0)
 *
 * IMPORTANT NOTICE:
 * This dataset is completely synthetic and deterministic, created exclusively for testing,
 * benchmarking, and comparing vector retrieval, hybrid retrieval, and cross-encoder reranking.
 * It contains NO real user, customer, or proprietary data.
 */

import type { EvaluationDataset } from "./evaluation.types.js";

export const SYNTHETIC_EVALUATION_DATASET_V1: EvaluationDataset = {
  version: "1.0.0",
  description:
    "Deterministic synthetic benchmark corpus and queries covering 8 key retrieval scenarios.",
  isSynthetic: true,
  documents: [
    {
      documentId: "doc-sla-001",
      documentName: "Cloud Platform Master Service Agreement & SLA.pdf",
      description: "Service level agreements, uptime tiers, and outage credit schedules.",
    },
    {
      documentId: "doc-sec-002",
      documentName: "Zero Trust Security Architecture Specification.pdf",
      description: "Authentication protocols, cryptographic ciphers, and key lifecycle management.",
    },
    {
      documentId: "doc-db-003",
      documentName: "Distributed Storage Engine Architecture Guide.pdf",
      description: "Vector indexing, HNSW algorithms, BM25 text retrieval, and MVCC concurrency.",
    },
    {
      documentId: "doc-hr-004",
      documentName: "Global Workforce Remote Operations Policy.pdf",
      description: "Home office equipment stipends, expense approval guidelines, and asset return.",
    },
  ],
  chunks: [
    // --- Document 1: SLA & MSA (doc-sla-001) ---
    {
      chunkId: "chk-sla-01",
      documentId: "doc-sla-001",
      documentName: "Cloud Platform Master Service Agreement & SLA.pdf",
      chunkIndex: 0,
      section: "Section 3.1: Availability Commitments",
      heading: "Monthly Uptime Percentage",
      text: "The Cloud Platform commits to maintaining a Monthly Uptime Percentage of at least 99.95% during each billing cycle. Monthly Uptime is calculated by subtracting from 100% the percentage of minutes during the month in which the core API was in an Unavailable state. Scheduled maintenance windows announced at least 72 hours in advance are excluded from downtime calculations.",
      keywords: ["uptime", "99.95%", "availability", "scheduled maintenance", "billing cycle"],
    },
    {
      chunkId: "chk-sla-02",
      documentId: "doc-sla-001",
      documentName: "Cloud Platform Master Service Agreement & SLA.pdf",
      chunkIndex: 1,
      section: "Section 3.2: Financial Remedies",
      heading: "Service Credit Calculation Table",
      text: "If the Monthly Uptime Percentage falls below the commitment, customer is eligible for Service Credits: Between 99.0% and 99.95% uptime grants a 10% credit. Between 95.0% and 99.0% uptime grants a 25% credit. Below 95.0% uptime grants a 50% credit. Service Credits must be requested in writing within thirty (30) days following the incident month.",
      keywords: ["service credits", "financial remedies", "downtime reimbursement", "10%", "25%", "50%"],
    },
    {
      chunkId: "chk-sla-03",
      documentId: "doc-sla-001",
      documentName: "Cloud Platform Master Service Agreement & SLA.pdf",
      chunkIndex: 2,
      section: "Section 7.4: Security Incident Protocol",
      heading: "Data Breach Notification Timeline",
      text: "In the event of a confirmed Security Incident involving unauthorized access to Customer Personal Data, InsightFlow shall notify Customer without undue delay and in no event later than 48 hours after becoming aware of the incident. The notification shall include the categories of data impacted, estimated scope, and recommended containment measures.",
      keywords: ["data breach", "notification timeline", "48 hours", "security incident", "unauthorized access"],
    },

    // --- Document 2: Zero Trust Security (doc-sec-002) ---
    {
      chunkId: "chk-sec-01",
      documentId: "doc-sec-002",
      documentName: "Zero Trust Security Architecture Specification.pdf",
      chunkIndex: 0,
      section: "Section 2.1: Cryptographic Standards",
      heading: "Encryption at Rest Specifications",
      text: "All persistent block volumes, customer document chunks, and vector embeddings are encrypted at rest using AES-256-GCM authenticated encryption. Encryption keys are managed through dedicated Hardware Security Modules (HSM) with automatic annual rotation and cryptographic envelope separation per tenant partition.",
      keywords: ["AES-256-GCM", "encryption at rest", "HSM", "cryptographic envelope", "authenticated encryption"],
    },
    {
      chunkId: "chk-sec-02",
      documentId: "doc-sec-002",
      documentName: "Zero Trust Security Architecture Specification.pdf",
      chunkIndex: 1,
      section: "Section 2.3: Inter-Service Communication",
      heading: "Mutual TLS & Certificate Revocation",
      text: "All inter-service microservice communication mandates mutual TLS (mTLS) with TLS v1.3. Service identities are verified using X.509 certificates with Online Certificate Status Protocol (OCSP) stapling and automated CRL cache invalidation within 15 minutes of revocation broadcast.",
      keywords: ["mTLS", "mutual TLS", "TLS 1.3", "OCSP stapling", "certificate revocation", "CRL"],
    },
    {
      chunkId: "chk-sec-03",
      documentId: "doc-sec-002",
      documentName: "Zero Trust Security Architecture Specification.pdf",
      chunkIndex: 2,
      section: "Section 5.2: Compliance Certifications",
      heading: "Annual Audit Certifications",
      text: "The infrastructure undergoes annual third-party independent audits. Compliance certifications include ISO/IEC 27001:2022, SOC-2 Type II report designation SOC2-2026-Q1, and HIPAA Security Rule alignment for protected health information storage partitions.",
      keywords: ["ISO/IEC 27001", "SOC-2 Type II", "SOC2-2026-Q1", "audit report", "HIPAA"],
    },

    // --- Document 3: Distributed Storage Engine (doc-db-003) ---
    {
      chunkId: "chk-db-01",
      documentId: "doc-db-003",
      documentName: "Distributed Storage Engine Architecture Guide.pdf",
      chunkIndex: 0,
      section: "Section 4.1: Vector Indexing",
      heading: "Hierarchical Navigable Small World (HNSW) Parameters",
      text: "Vector retrieval operates on Hierarchical Navigable Small World (HNSW) graph indices configured with M=16 bidirectional links per node and efConstruction=200 for index build accuracy. Cosine distance metric is accelerated using AVX-512 SIMD vector instructions across 1536-dimensional embedding spaces.",
      keywords: ["HNSW", "vector index", "efConstruction", "M=16", "cosine distance", "AVX-512", "1536"],
    },
    {
      chunkId: "chk-db-02",
      documentId: "doc-db-003",
      documentName: "Distributed Storage Engine Architecture Guide.pdf",
      chunkIndex: 1,
      section: "Section 4.3: Hybrid Fusion Strategy",
      heading: "Reciprocal Rank Fusion Implementation",
      text: "Hybrid search merges sparse lexical BM25 term matching with dense semantic vector candidates using Reciprocal Rank Fusion (RRF). Scores are computed as sum(1 / (k + rank)) with smoothing factor k=60. Dual-channel retrieval ensures exact token preservation alongside semantic conceptual generalization.",
      keywords: ["Reciprocal Rank Fusion", "RRF", "BM25", "k=60", "lexical", "vector", "hybrid fusion"],
    },
    {
      chunkId: "chk-db-03",
      documentId: "doc-db-003",
      documentName: "Distributed Storage Engine Architecture Guide.pdf",
      chunkIndex: 2,
      section: "Section 6.2: Data Lifecycle",
      heading: "Tiered Storage and Automated Deletion",
      text: "Document chunks and embeddings transition from NVMe hot tier to S3 Glacier cold archive after 180 days of inactivity. User deletion requests trigger cryptographic erasure across all storage partitions within 24 hours, followed by compaction tombstone purge within 7 days.",
      keywords: ["tiered storage", "data lifecycle", "automated deletion", "cryptographic erasure", "tombstone purge"],
    },

    // --- Document 4: Remote Operations (doc-hr-004) ---
    {
      chunkId: "chk-hr-01",
      documentId: "doc-hr-004",
      documentName: "Global Workforce Remote Operations Policy.pdf",
      chunkIndex: 0,
      section: "Section 2.1: Workspace Allowance",
      heading: "Home Office Technology Stipend",
      text: "Full-time remote team members receive an initial one-time home office technology stipend of $1,500 USD for ergonomic desks, monitors, and workspace essentials. In addition, an annual wellness and home workspace refresh allowance of $500 USD is credited on the employee's service anniversary date.",
      keywords: ["technology stipend", "$1,500", "home office allowance", "workspace refresh", "ergonomic desk"],
    },
    {
      chunkId: "chk-hr-02",
      documentId: "doc-hr-004",
      documentName: "Global Workforce Remote Operations Policy.pdf",
      chunkIndex: 1,
      section: "Section 4.3: Offboarding Protocol",
      heading: "Hardware Asset Recovery Guidelines",
      text: "Upon contract termination or departure, all company-issued laptop computers, security YubiKeys, and peripheral hardware must be returned via prepaid courier packaging within fourteen (14) calendar days. Failure to return designated assets within thirty (30) days results in remote device lock and withholding of final equipment clearance.",
      keywords: ["hardware return", "asset recovery", "contract termination", "14 days", "prepaid courier"],
    },
  ],
  queries: [
    // Scenario 1: Exact terminology matches
    {
      queryId: "Q1-EXACT-AES",
      query: "AES-256-GCM authenticated encryption at rest",
      scenario: "exact_terminology",
      description: "Exact cryptographic cipher terminology matching security specifications.",
      groundTruth: [
        {
          chunkId: "chk-sec-01",
          documentId: "doc-sec-002",
          grade: 3,
          rationale: "Directly specifies AES-256-GCM authenticated encryption at rest.",
        },
      ],
    },

    // Scenario 2: Semantic / Paraphrased queries (different vocabulary)
    {
      queryId: "Q2-SEM-DOWNTIME",
      query: "What financial reimbursement can clients claim if service is unavailable?",
      scenario: "semantic_paraphrased",
      description: "Paraphrased query matching service credit policies without using exact word SLA.",
      groundTruth: [
        {
          chunkId: "chk-sla-02",
          documentId: "doc-sla-001",
          grade: 3,
          rationale: "Defines service credit percentages for monthly downtime tiers.",
        },
        {
          chunkId: "chk-sla-01",
          documentId: "doc-sla-001",
          grade: 1,
          rationale: "Defines what constitutes an unavailable state and monthly uptime threshold.",
        },
      ],
    },

    // Scenario 3: Technical terminology queries
    {
      queryId: "Q3-TECH-MTLS",
      query: "mutual TLS certificate revocation using OCSP stapling",
      scenario: "technical_terminology",
      description: "Dense technical terminology query on cryptographic inter-service security.",
      groundTruth: [
        {
          chunkId: "chk-sec-02",
          documentId: "doc-sec-002",
          grade: 3,
          rationale: "Explicitly details mTLS, TLS 1.3, OCSP stapling, and CRL invalidation.",
        },
      ],
    },

    // Scenario 4: Contextual understanding queries
    {
      queryId: "Q4-CTX-OFFBOARD",
      query: "What happens to employee laptops and equipment when a remote contract ends?",
      scenario: "contextual_understanding",
      description: "Contextual query regarding departing remote workers and hardware recovery.",
      groundTruth: [
        {
          chunkId: "chk-hr-02",
          documentId: "doc-hr-004",
          grade: 3,
          rationale: "Details 14-day prepaid courier return requirement upon contract termination.",
        },
      ],
    },

    // Scenario 5: Multiple relevant chunks
    {
      queryId: "Q5-MULTI-SLA",
      query: "What are the platform uptime commitments and corresponding service credit rates?",
      scenario: "multiple_relevant_chunks",
      description: "Query whose complete answer spans multiple distinct chunk sections.",
      groundTruth: [
        {
          chunkId: "chk-sla-01",
          documentId: "doc-sla-001",
          grade: 2,
          rationale: "Covers 99.95% monthly uptime commitment.",
        },
        {
          chunkId: "chk-sla-02",
          documentId: "doc-sla-001",
          grade: 3,
          rationale: "Covers service credit rates (10%, 25%, 50%).",
        },
      ],
    },

    // Scenario 6: Queries where lexical retrieval is expected to help (rare tokens / IDs)
    {
      queryId: "Q6-LEX-SOC2",
      query: "SOC2-2026-Q1 audit compliance certification report",
      scenario: "lexical_helps",
      description: "Query featuring a specific code token (SOC2-2026-Q1) where lexical BM25 excels.",
      groundTruth: [
        {
          chunkId: "chk-sec-03",
          documentId: "doc-sec-002",
          grade: 3,
          rationale: "Directly contains SOC2-2026-Q1 audit designation.",
        },
      ],
    },

    // Scenario 7: Queries where vector retrieval is expected to help (semantic conceptual search)
    {
      queryId: "Q7-VEC-WELLNESS",
      query: "workspace ergonomics assistance and setup funding for telecommuting staff",
      scenario: "vector_helps",
      description: "Synonym-rich query matching remote tech stipend without keyword overlap.",
      groundTruth: [
        {
          chunkId: "chk-hr-01",
          documentId: "doc-hr-004",
          grade: 3,
          rationale: "Covers home office ergonomic setup stipend ($1,500) and annual allowance ($500).",
        },
      ],
    },

    // Scenario 8: Queries where correct answer is NOT represented in candidate set
    {
      queryId: "Q8-NONE-PETS",
      query: "Can employees bring dogs or emotional support animals to the physical office?",
      scenario: "no_relevant_chunks",
      description: "Out-of-corpus query testing retrieval safety when no ground truth matches exist.",
      groundTruth: [],
      notes: "Tests zero-relevant recall and precision handling; candidate set contains no answer.",
    },

    // Additional query for HNSW / Vector Indexing
    {
      queryId: "Q9-TECH-HNSW",
      query: "HNSW vector graph index construction parameters and cosine SIMD acceleration",
      scenario: "technical_terminology",
      description: "Specific database engineering parameters (M=16, efConstruction=200, AVX-512).",
      groundTruth: [
        {
          chunkId: "chk-db-01",
          documentId: "doc-db-003",
          grade: 3,
          rationale: "Explains HNSW M=16, efConstruction=200, and AVX-512 cosine SIMD acceleration.",
        },
      ],
    },

    // Additional query for Hybrid Fusion
    {
      queryId: "Q10-TECH-RRF",
      query: "Reciprocal Rank Fusion k=60 combining BM25 and vector search",
      scenario: "exact_terminology",
      description: "Hybrid retrieval mechanics and RRF score calculation formula.",
      groundTruth: [
        {
          chunkId: "chk-db-02",
          documentId: "doc-db-003",
          grade: 3,
          rationale: "Explains RRF formula with smoothing factor k=60 merging BM25 and vector search.",
        },
      ],
    },
  ],
};
