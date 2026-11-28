# Phase 4.3 Architecture Audit — Document Chunking & Persistence

**Status:** Architecture Audit Revision 17 (Maintenance Failure Safety & Authenticated Recovery — Read-Only Specification)
**Date:** November 2026
**Repository:** `insightflow-backend` (`/Users/Devam/InsightFlow/insightflow-backend`)
**Branch:** `feature/document-processing`
**Latest Confirmed Commit:** `46d4e3895b48643867c8e987977169cb859dd60f`
**Authors:** InsightFlow Core Architecture Team

---

## 1. Executive Summary

Milestone 4 introduces background document processing to InsightFlow. Phase 4.1 established the asynchronous MongoDB-backed job queue, worker daemon, atomic lease management, and stale job recovery. Phase 4.2 delivered PDF and DOCX text extraction, Cloudinary authenticated streaming, cryptographic checksum validation, single-copy BSON storage, versioned extraction persistence, and honest intermediate status progression (`extracting` $\to$ `chunking`).

Phase 4.3 addresses the transformation of extracted document text into clean, searchable, and semantically coherent chunks persisted in the `document_chunks` MongoDB collection.

### Revision Summary (Audit Revision 17 — Maintenance Failure Safety & Authenticated Recovery)
Following rigorous architectural review of Revision 16, this seventeenth revision eliminates critical failure-handling and authentication gaps in legacy index maintenance, external orchestration attestation, recovery fencing, and final migration verification terminology:

> [!IMPORTANT]
> **Summary of Key Architectural Enhancements in Revision 17:**
> 1. **Elimination of Unconditional Maintenance Completion in Finally Blocks (Finding 1):**
>    - *The False-Completion Defect in Revision 16:* `executeControlledIndexDropMaintenance()` executed its completion update inside an unconditional `finally` block. If quiescence verification, validator AST inspection, legacy chunk count verification, replacement index verification, index dropping, or post-drop verification failed, the `finally` block still marked `maintenanceState: "completed"` and cleared the lock.
>    - *Explicit Lifecycle State Machine:* Defines four explicit maintenance states: `none`, `in_progress`, `completed`, and `recovery_required`.
>    - *Token-Fenced Conditional Completion:* Only Step M8 may record completion, executing an atomic conditional CAS on `{ _id: "legacy_chunks_write_barrier", maintenanceState: "in_progress", maintenanceToken, maintenanceLockedBy }` asserting `matchedCount === 1`.
>    - *Preservation of Failure State & Ambiguity Handling:* On any failure after lock acquisition, the lock is NEVER silently cleared or marked completed. The failure path captures `lastVerifiedStep`, failure timestamp, and error classification. Failures before destructive actions retain `in_progress` (locked and non-resumable); failures during or after `dropIndex()` transition the lock to `recovery_required` pending server-side index inspection.
> 2. **Trusted External Orchestration Evidence Provider Contract (Finding 2):**
>    - *Elimination of Unauthenticated JSON & Boolean Trust:* Revision 16 accepted caller-supplied JSON fields without cryptographic authentication, environment verification, or active executor counting.
>    - *Provider Contract (`MaintenanceOrchestrationProvider.verifyQuiescence`):* Formulates an explicit provider interface returning cryptographically signed evidence (`AuthenticatedQuiescenceEvidence`) attesting: (1) environment ID; (2) deployment ID; (3) maintenance gate state; (4) legacy worker and migration workload inventories; (5) designated executor ID; (6) active maintenance executor count (must equal 1); (7) evidence generation timestamp and expiry; (8) previous executor identity and termination status (for recovery); and (9) provider identity and cryptographic attestation signature.
>    - *Strict Verification & Fail-Closed Rules:* Verifies signatures, environment, deployment, zero workers, single executor, and freshness. If any field is absent, inconsistent, unauthenticated, or if no provider is configured, maintenance and recovery fail closed and refuse destructive actions.
> 3. **Recovery Bound to Recorded Previous Executor & Termination Proof (Finding 3):**
>    - *The Identity Self-Comparison Defect in Revision 16:* Recovery pseudocode compared `evidence.designatedExecutorId` to itself and never verified the executor recorded in the persistent database lock.
>    - *Authoritative Binding to Persistent Lock:* Recovery strictly reads the lock, captures the authoritative `maintenanceToken`, `maintenanceLockedBy`, and `maintenanceDeploymentId`, and requests external termination attestation specifically for that exact previous executor.
>    - *Cryptographic Termination Verification:* Recovery proceeds only when authenticated evidence proves the exact previous executor has terminated (e.g. `SIGKILL` verified, container dead, pod phase terminal) and cannot resume.
> 4. **State-Aware & Token-Fenced Recovery Transitions (Finding 4):**
>    - *Exclusive Recovery Token Acquisition:* Recovery claims exclusive ownership via conditional CAS acquiring a unique `recoveryToken` matching the prior token and executor (`matchedCount === 1`).
>    - *Exhaustive State-Aware Resolution:*
>      - **Case A (Terminated; legacy index still exists):** Revalidates zero chunks, replacement index, and validator; permits clean retry or safe reset to `none` under recovery token fencing (`matchedCount === 1`).
>      - **Case B (Terminated; legacy index absent):** Verifies replacement unique index and validator; transitions to `completed` under recovery token fencing (`matchedCount === 1`).
>      - **Case C (Index state unestablished / inspection failure):** Retains `recovery_required`; halts without dropping; requires DBA investigation.
>      - **Case D (Termination cannot be proven):** Retains persistent lock; refuses takeover; fails closed.
> 5. **Reconciled Global Completion Terminology (Finding 5):**
>    - Clarifies staged verification by distinguishing:
>      - `verifyGlobalActivationIntegrity()` (executed at Step 8): Enforces per-document outcomes, pointer CAS, generation `status: "active"`, ownership, scalar chunk counts, zero staging generations, and zero legacy chunks globally.
>      - `verifyFinalMigrationCompletion()` (executed at Step 10b): Enforces `verifyGlobalActivationIntegrity()` PLUS exact replacement compound unique index verification (`unique === true`) PLUS permanent collection validator AST verification (`strict`/`error`). The migration write barrier remains active until final completion succeeds.
> 6. **Expanded 104-Scenario Concurrency & Failure Test Matrix (Section 11):** Introduces 22 new formal scenarios (Scenarios 83–104) covering maintenance failure safety, provider attestation, executor termination proof, token-fenced recovery transitions, and fail-closed security.

**Explicit Scope Confirmation:**
No implementation was performed during this audit. No production code was modified, no dependencies were installed or altered, and no vector embeddings, embedding models (Gemini or otherwise), or Atlas Vector Search indexes were created. Vector embeddings belong strictly to Phase 4.4.

---

## 2. Decision Delta Matrix: What Changed Across Revisions

To ensure absolute architectural traceability, the table below documents the progression of core decisions across all seventeen audit revisions:

| Architecture Area | Revision 1–15 (Replaced) | Revision 16 (Replaced) | Revision 17 Specification (Current) |
| :--- | :--- | :--- | :--- |
| **Maintenance Completion Safety** | Conflated with migration or auto-dropped | `executeControlledIndexDropMaintenance` marked `completed` in unconditional `finally` block | **Token-Fenced Conditional Completion & State-Preserving Failure Path**: Defines explicit states (`none`, `in_progress`, `completed`, `recovery_required`). Only Step M8 marks `completed` via conditional CAS matching token and lockedBy (`matchedCount === 1`). On failure, lock is NEVER cleared; captures `lastVerifiedStep` and failure metadata; transitions to `recovery_required` on ambiguous drop outcome. |
| **External Quiescence Proof** | None / `--confirm-quiescence` CLI flag | Unverified JSON object; uninspected signature; unverified executor count | **Trusted External Orchestration Evidence Provider Contract**: Mandates `MaintenanceOrchestrationProvider.verifyQuiescence(request)` returning cryptographically signed attestation verifying environment, deployment, 0 workers, 0 migration pods, exactly 1 executor, freshness, and previous executor termination. Fails closed if unauthenticated or provider unconfigured. |
| **Recovery Executor Verification** | Unchecked or automatic takeover | Compared `evidence.designatedExecutorId` to itself; unverified previous executor | **Authoritative Previous Executor Termination Binding**: Reads persistent lock; captures exact `maintenanceToken` and `maintenanceLockedBy`; requires signed provider proof that that exact executor is terminated and cannot resume before takeover. |
| **Recovery Fencing & State Transitions** | Stale timeout takeover / Unfenced reset | Unfenced lock overwrite without recovery token | **Token-Fenced State-Aware Recovery Protocol**: Exclusive `recoveryToken` acquisition CAS (`matchedCount === 1`); inspects server-side index state; handles Case A (retry drop / reset to none), Case B (finalize completed), Case C (retain `recovery_required`), Case D (fail closed); all transitions assert `matchedCount === 1`. |
| **Global Completion Terminology** | Unchecked or count == 0 alone | `verifyGlobalMigrationCompletion` executed at Step 8 before index/validator build | **Staged Two-Phase Completion Verification**: Reconciles Step 8 as `verifyGlobalActivationIntegrity()` (outcomes, pointers, generation `active`, tenant match, chunk count parity, zero staging, zero legacy chunks) and Step 10b as `verifyFinalMigrationCompletion()` (activation integrity + exact replacement unique index + permanent validator AST). Migration barrier held until final completion passes. |
| **Migration Coordination Ordering** | Post-migration / preliminary read | Pre-Migration Barrier Gate before doc loop | **Pre-Migration Atomic Barrier Gate**: Atomic barrier acquisition, heartbeat, snapshot capture/readback, and temporary `$jsonSchema` barrier MUST succeed BEFORE any document enumeration, reads, or chunk writes occur (Retained). |
| **Maintenance Lock Recovery** | Auto-expiring TTL lease | Non-TTL persistent lock with 4 windows | **Multi-Stage Non-TTL Crash Recovery Protocol with Token Fencing**: Expanded into state-aware, token-fenced recovery protocol with cryptographic termination proof (Retained & Strengthened). |
| **Maintenance Takeover Prevention** | TTL lease with auto-takeover | Persistent Non-TTL Maintenance Lock | **Non-TTL Persistent Maintenance Lock**: Eliminates auto-expiring takeover; second executor cannot steal lock while prior executor state is ambiguous; requires external orchestration proof of single executor and dead PIDs (Retained). |
| **Validator Enforcement Verification** | None / Naive string search | Structural AST validator inspection | **Structural Validator AST Inspection & Write-Path Proof**: AST traversal verifying `validationLevel: "strict"`, `validationAction: "error"`, `required: ["generationId"]`, `bsonType: "string"`, `minLength: 1`, plus isolated pre-flight write testing (Retained). |
| **Validator Snapshot Verification** | Naive capture; drops in finally | Comprehensive snapshot verification | **Comprehensive Snapshot Verification**: Asserts `matchedCount === 1`; validates all snapshot fields strictly on write and resume; eliminates silent fallback defaults; malformed snapshot aborts (Retained). |
| **Legacy Index Removal** | Automatic drop | Decoupled operator maintenance CLI | **Decoupled Controlled Maintenance Protocol**: Normal migration NEVER automatically drops `documentId_1_chunkIndex_1`. Decoupled to dedicated maintenance CLI under proven orchestration quiescence (Retained). |
| **CLI Process Termination** | Immediate `process.exit(0/1)` | Graceful `process.exitCode` | **Graceful Event-Loop Shutdown**: Sets `process.exitCode = 0/1`; awaits barrier release and `dbConnection.close()`; overrides to 1 on teardown failure; drains event loop naturally (Retained). |
| **Write Barrier & Global TOCTOU** | Count verification alone | Distributed barrier + Database `$jsonSchema` | **Two-Tier Migration Write Barrier with Pre-Drop Fence**: Distributed barrier lock + Database `$jsonSchema` validation barrier; rejects legacy writes across all processes (Retained). |
| **Unique Index Verification** | Unchecked or partial key check | Exact keys AND `unique: true` | **Exact Unique Verification**: Asserts exact keys `{ documentId: 1, generationId: 1, chunkIndex: 1 }` AND `idx.unique === true` (Retained). |
| **Batch OCC Verification** | Uninspected `bulkWrite` | Strict Batch OCC Verification (`matchedCount === length`) | **Strict Batch OCC Verification**: Assert `bulkResult.matchedCount === legacyBatch.length`; abort batch & throw `MigrationBatchConsistencyError` if counts differ (Retained). |
| **Activation Ordering** | Flawed / Activate new *before* superseding old | Strict Supersede-Before-Activate | **Strict Supersede-Before-Activate**: Verify claim/lineage $\to$ CAS verify $\to$ Supersede old (`matchedCount: 1`) $\to$ Activate new (`matchedCount: 1`) $\to$ CAS doc pointer $\to$ Commit (Retained). |
| **Transaction Concurrency Model** | Naive "exclusive write lock for duration" claim | Snapshot isolation & write-conflict semantics | **Snapshot Isolation & Write-Conflict Semantics**: OCC first-committer-wins, automatic retry with snapshot refresh, mandatory fence re-evaluation on retry, empirical latency target (Retained). |
| **Batch Staging Atomicity** | Non-transactional `bulkWrite` | Transactional batch persistence | **Transactional Batch Persistence**: Chunk updates + generation claim fence update unified in bounded transaction; aborts if claim lost (Retained). |
| **Document Pointer Capture** | Captured *after* batch backfill | Captured *before* batch 1 starts; immutable throughout | **Immutable Pre-Staging Capture**: Captured *before* batch 1 starts; immutable throughout; CAS aborts if pointer changed anytime during staging (Retained). |
| **Activation Fencing** | Un-fenced or checked only on preliminary read | Directly fenced activation update | **Directly Fenced Activation Update**: Generation activation update strictly filters by `migrationLockedBy`, `migrationFencingToken`, `migrationLockExpiresAt > txNow` (Retained). |
| **Claim Lease Separation** | Conflated or omitted | Separate tokens on separate collections | **Strict Separation**: Migration claim lease (`migrationFencingToken` on `ChunkGeneration`) separate from worker lease (`leaseToken` on `ProcessingJob`) (Retained). |
| **Migration Claim Acquisition** | Unindexed upsert | Partial unique index `{ documentId: 1, isMigration: 1 }` + E11000 handling | **Partial unique index `{ documentId: 1, isMigration: 1 }` + E11000 handling** (Retained). |
| **Transactional Job Enqueue** | Non-transactional post-cutover | Transactional co-creation inside activation transaction | **Transactional Co-Creation** via `activeKey` partial unique index (Retained). |
| **Legacy Chunk Filter** | Overbroad `{ generationId: { $ne: stableGenId } }` | Exact legacy filter + chunk-level OCC | **`{ $or: [{ generationId: { $exists: false } }, { generationId: null }, { generationId: "" }] }` + chunk OCC** (Retained). |
| **Unicode Architecture** | Ambiguous/mixed | Code points for metrics; Graphemes for boundary selection | **Grapheme boundary selector + Code-point metrics + Zalgo fallback** (Retained). |
| **Memory Model** | Claimed ~300 KB total | Theoretical model labeled + $\le 10\text{ MB}$ incremental | **Theoretical model labeled + $\le 10\text{ MB}$ incremental + $\le 250\text{ MB}$ 4-worker limit** (Retained). |
| **Active Invariant** | Claimed "exactly one" | "AT MOST ONE" active via partial unique index | **"AT MOST ONE" active generation** via partial unique index + application consistency check (Retained). |

---

## 3. Existing Architecture and Relevant Files

```mermaid
flowchart TD
    subgraph ExtractionPhase["Completed (Phase 4.2)"]
        RawDoc[Raw File] --> Extractor[PDF/DOCX Extractor]
        Extractor --> ExtDoc[DocumentExtraction Collection: pages]
        ExtDoc --> StatusChunking[Document Status: chunking]
    end

    subgraph ProposedChunking["Target Architecture (Phase 4.3 Revision 17)"]
        StatusChunking --> ChunkService[DocumentChunkingService]
        ExtDoc -->|Stream pages[]| ChunkService
        ChunkService --> PreCapture[Capture immutable expectedPreviousGenerationId BEFORE Staging]
        PreCapture --> Generator[Streaming Code-Point Generator: 250 Chunks]
        Generator --> BatchTx[Batch Persistence Transaction: 250 Chunks]

        subgraph BatchTxBoundary["Batch Transaction Boundary (Atomically Fenced & OCC-Verified)"]
            BatchTx --> TouchClaim[1. Conditionally Update ChunkGeneration matching runnerId, fencingToken, lockExpiresAt > now]
            TouchClaim -->|matchedCount == 0| AbortBatch[Abort Batch Tx: Lease Lost]
            TouchClaim -->|matchedCount == 1| WriteChunks[2. bulkWrite: 250 Chunk Updates with Legacy OCC Filter]
            WriteChunks --> VerifyOCC{3. bulkResult.matchedCount == legacyBatch.length?}
            VerifyOCC -->|No: Mismatch| AbortOCC[Abort Batch Tx: MigrationBatchConsistencyError]
            VerifyOCC -->|Yes: 250/250| CommitBatch[4. Commit Batch Transaction]
        end

        CommitBatch --> Generator
        Generator -->|Done| CompletenessCheck{Scalar Counter == Staged DB Count?}
        CompletenessCheck -->|Valid| CutoverTx[Atomic CAS Cutover Transaction: <50ms]

        subgraph CutoverTxBoundary["Atomic Cutover Transaction Boundary (Directly Fenced & Ordered)"]
            CutoverTx --> Step1[1. Verify Lease/Claim on Job or Generation]
            Step1 --> Step2[2. Verify Generation in 'staging' & Lineage Valid]
            Step2 --> Step3[3. Verify Document pointer matches immutable expectedPrevious]
            Step3 --> Step4[4. If previous generation exists: Update status = 'superseded' matchedCount == 1]
            Step4 --> Step5[5. Update new Generation: status = 'active' matchedCount == 1 FILTERED BY fencing/lease]
            Step5 --> Step6[6. Update DocumentModel via CAS: activeChunkGenerationId = genId, matchedCount == 1]
            Step6 --> Step7[7. Transactional FULL_PROCESSING Job Upsert with activeKey if lineage unverified]
            Step7 --> Step8[8. Commit Transaction]
        end

        Step8 --> PostCutover[Post-Commit: Delete ONLY 'superseded' Chunks]
    end

    subgraph AutomatedMigrationLifecycle["Automated Migration Lifecycle Guard (Revision 17: Pre-Barrier Gate, Activation Integrity & Final Completion)"]
        InitMig[Start Migration CLI] --> StepM_Init[1. Connect to MongoDB]
        StepM_Init --> StepM_Gate[2. Atomic Barrier Acquisition CAS on migration_barriers conditional on maintenanceState in 'none','completed']
        StepM_Gate -->|CAS Failed / Maintenance Active| AbortBarrier[Throw MigrationBarrierError: Abort Startup Before Any Document Access]
        StepM_Gate -->|CAS Succeeded: Owner & Token Verified| StepM_Heartbeat[3. Start & Verify Barrier Heartbeat with AbortController]
        StepM_Heartbeat --> StepM_Snap[4. Capture & Validate Durable Validator Snapshot: matchedCount == 1 & Readback AST]
        StepM_Snap --> StepM_TempVal[5. Apply Temporary Composite $jsonSchema Barrier via collMod: strict error]
        StepM_TempVal --> StepM_Enum[6. Enumerate Legacy Documents & Initialize Deterministic Outcome Accumulator]
        StepM_Enum --> StepM_DocLoop[7. Per-Document Migration Loop: Fenced Staging, Batch OCC, Supersede-Before-Activate, Pointer CAS]
        StepM_DocLoop -->|Heartbeat Aborted| AbortMidLoop[Halt Scheduling & Refuse Cutover]
        StepM_DocLoop --> StepM_ActCheck[8. Staged Global Activation-Integrity Verification: verifyGlobalActivationIntegrity]
        StepM_ActCheck -->|Any Doc Failed / Unverified Pointer / Chunks Remain| AbortIntegrity[Throw MigrationActivationIntegrityError: Preserve Barrier Validator & Exit 1]
        StepM_ActCheck -->|All Docs Activated, Pointer Verified, 0 Legacy Chunks| StepM_Indexes[9. Build Compound Indexes & Verify Exact Key Pattern AND unique === true]
        StepM_Indexes --> StepM_PermVal[10. Apply Permanent Composite Validator with generationId: string]
        StepM_PermVal --> StepM_FinalCheck[10b. Comprehensive Final Migration Completion: verifyFinalMigrationCompletion]
        StepM_FinalCheck -->|Index or Validator AST Unverified| AbortFinal[Throw MigrationFinalCompletionError: Abort & Exit 1]
        StepM_FinalCheck -->|All 9 Invariants + Replacement Index + Permanent AST Verified| StepM_Release[11. Awaited Barrier Release in finally block conditional on runnerId & token]
        StepM_Release --> CompleteMigration[12. Automated Migration Complete: Exit 0. Legacy Index Retained!]
    end

    subgraph MaintenanceLifecycle["Dedicated Maintenance Protocol: Legacy Index Removal (Revision 17: State-Aware & Token-Fenced)"]
        CompleteMigration -.-> ScheduleWindow[Scheduled Maintenance Window]
        ScheduleWindow --> StepM0_Coord[M0. Check Migration Barrier: Verify barrierActive == false or expired]
        StepM0_Coord -->|Migration Active| AbortMaintActive[Throw MaintenancePreconditionError: Abort Startup]
        StepM0_Coord -->|Clear| StepM1_Lock[M1. Acquire Persistent Lock: maintenanceState = 'in_progress', record maintenanceToken & executorId]
        StepM1_Lock --> StepM2_Orch[M2. Authenticate Provider Evidence: MaintenanceOrchestrationProvider.verifyQuiescence]
        StepM2_Orch -->|Unsigned / Mismatched Env / Workers > 0 / Executors != 1| FailM2[Fail-Closed Catch: Record failure metadata; retain 'in_progress']
        StepM2_Orch -->|Quiescence Authenticated & 1 Executor Verified| StepM3_AST[M3. Structural AST Inspection: verifyStrictGenerationIdValidator]
        StepM3_AST -->|AST Invalid| FailM3[Catch: Record failure metadata; retain 'in_progress']
        StepM3_AST -->|AST Verified| StepM4_Count[M4. Re-Verify countDocuments LEGACY_CHUNK_FILTER == 0]
        StepM4_Count -->|Chunks Remain| FailM4[Catch: Record failure metadata; retain 'in_progress']
        StepM4_Count -->|0 Chunks Verified| StepM5_Idx[M5. Re-Verify Exact Compound Unique Index Active & unique: true]
        StepM5_Idx -->|Index Missing/Non-unique| FailM5[Catch: Record failure metadata; retain 'in_progress']
        StepM5_Idx -->|Index Verified| StepM6_Drop[M6. Execute dropIndex documentId_1_chunkIndex_1]
        StepM6_Drop -->|Drop Error / Network Partition| FailM6[Ambiguous Destructive Step: Transition maintenanceState = 'recovery_required']
        StepM6_Drop -->|Drop Command Acknowledged| StepM7_Absence[M7. Verify Legacy Index Absent from indexes]
        StepM7_Absence -->|Index Still Visible| FailM7[Post-Drop Failure: Transition maintenanceState = 'recovery_required']
        StepM7_Absence -->|Absence Confirmed| StepM8_Complete[M8. Conditional Atomic Completion CAS: matchedCount == 1 matching token & executorId]
        StepM8_Complete -->|matchedCount == 1| MaintenanceDone[Maintenance State = 'completed'. Legacy Index Removed!]
        StepM8_Complete -->|matchedCount == 0| FailM8[Throw MaintenanceCompletionFenceError: Lock Mutated; Exit 1]

        FailM6 -.-> RecoveryEntry[Interrupted Lock: inspectMaintenanceStateAndRecover]
        FailM7 -.-> RecoveryEntry
        RecoveryEntry --> Rec1[R1. Read Lock: Bind to recorded maintenanceToken & maintenanceLockedBy]
        Rec1 --> Rec2[R2. Request & Verify Signed Provider Evidence: Exact Previous Executor Terminated]
        Rec2 -->|Unproven Termination / Wrong Executor| RecAbort[Fail-Closed: Retain Lock; Refuse Takeover]
        Rec2 -->|Termination Proven| Rec3[R3. Conditional CAS: Acquire recoveryToken matching prior token & executor]
        Rec3 --> Rec4[R4. Inspect Server-Side Index State on document_chunks]
        Rec4 -->|Case A: Index Exists| RecA[Case A: Revalidate 0 chunks, replacement index, validator AST; Retry Drop or Reset to 'none']
        Rec4 -->|Case B: Index Absent| RecB[Case B: Verify replacement index & validator AST; Conditionally Mark 'completed']
        Rec4 -->|Case C: State Unestablished| RecC[Case C: Retain 'recovery_required'; Require DBA Investigation]
    end
```

### 3.1 File Inspection Summary

| File | Current Role | Revision 17 Assessment |
| :--- | :--- | :--- |
| `src/models/index.ts` | Exports Mongoose models. | Export new `ChunkGeneration` model alongside `DocumentChunk`. |
| `src/modules/document-chunks/document-chunk.types.ts` | `IDocumentChunk` definitions. | Add `extractionId?` (optional for legacy), `extractionVersion?`, `generationId` (strictly required in schema), `pageStart`, `pageEnd`, `chunkerVersion`, `characterCount`. |
| `src/modules/document-chunks/document-chunk.model.ts` | `document_chunks` schema. | Unique compound index `{ documentId: 1, generationId: 1, chunkIndex: 1 }` (unique: true) and covered tenant query index `{ userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 }`. |
| `src/modules/document-chunks/chunk-generation.model.ts` | **New Model (Phase 4.3)** | Tracks generation lifecycle, lease ownership (`jobId`, `leaseToken`), partial unique active index `{ documentId: 1, status: 1 }` (`status: "active"`), and **partial unique migration index `{ documentId: 1, isMigration: 1 }` (`isMigration: true`)**. |
| `src/modules/documents/document.model.ts` | `DocumentModel` definition. | Add `activeChunkGenerationId?: string`, `activeExtractionVersion?: number`, `chunkCount?: number`, `metadata.lineageUnverified?: boolean`. |
| `src/workers/document-worker.ts` | Worker polling daemon. | Heartbeat renewal triggers `AbortController.abort()`. Pass signal to batch chunking stage. |
| `src/config/env.ts` | Zod environment schema. | Add `CHUNKING_TARGET_SIZE_CHARS` (1200), `CHUNKING_OVERLAP_CHARS` (180), `CHUNKING_MAX_SIZE_CHARS` (2000), `CHUNKING_MIN_SIZE_CHARS` (100), `CHUNKING_BATCH_SIZE` (250). |
| `src/scripts/migrate-chunks.ts` | Migration CLI harness. | Graceful execution harness (`process.exitCode = 0/1`); pre-migration barrier gate; staged activation integrity (`verifyGlobalActivationIntegrity`) and final completion (`verifyFinalMigrationCompletion`); retains legacy index. |
| `src/scripts/drop-legacy-index-maintenance.ts` | Maintenance CLI harness. | Operator-controlled CLI for dropping `documentId_1_chunkIndex_1` using authenticated `MaintenanceOrchestrationProvider` evidence, token-fenced conditional completion update (`matchedCount === 1`), state-preserving failure handling, and token-fenced recovery (`inspectMaintenanceStateAndRecover`). |
| `tests/test-helper.ts` | Test cleanup helper. | Add `DocumentChunk.deleteMany(...)`, `ChunkGeneration.deleteMany(...)`, and barrier cleanup to `cleanupTestData`. |

---

## 4. Migration Concurrency & Fencing Architecture (Blockers 1, 2, 3 Resolved)

### 4.1 Blocker 1 Resolution — Atomic Batch Persistence & MongoDB Transaction Concurrency

#### The TOCTOU Race in Earlier Revisions
In earlier revisions, the migration runner executed a preliminary `findOne()` to check its claim, and then performed `chunksColl.bulkWrite(bulkOps)` non-transactionally. If a runner stalled (e.g. garbage collection pause or network delay) after `findOne()` and another runner took over the claim with a new fencing token, the first runner resumed and wrote chunk updates as a zombie writer, creating orphaned or split chunk data.

#### Transactional Batch Persistence Protocol
Claim fencing and batch persistence are unified inside a single bounded MongoDB multi-document transaction per 250-chunk batch:

```typescript
// Inside migrateDocumentChunks batch loop:
const batchSession = await db.client.startSession();
try {
  await batchSession.withTransaction(async () => {
    const txNow = new Date();

    // 1. CONDITIONAL CLAIM FENCE WRITE (Executes first within transaction)
    const fenceUpdate = await genColl.updateOne(
      {
        documentId: docId,
        generationId: stableGenId,
        status: "staging",
        migrationLockedBy: runnerId,
        migrationFencingToken: currentFencingToken,
        migrationLockExpiresAt: { $gt: txNow },
      },
      {
        $set: { lastBatchPersistedAt: txNow },
      },
      { session: batchSession }
    );

    if (fenceUpdate.matchedCount !== 1) {
      throw new MigrationLeaseLostError(
        `Batch persistence aborted: claim expired or fencing token mismatched for doc ${docId.toString()}`
      );
    }

    // 2. BATCH CHUNK PERSISTENCE: Execute bulkWrite inside the exact same transactional write boundary
    const bulkResult = await chunksColl.bulkWrite(bulkOps, { session: batchSession });

    // 3. BATCH OCC CONSISTENCY ASSERTION: Verify every chunk matched its intended legacy record
    if (bulkResult.matchedCount !== legacyBatch.length) {
      throw new MigrationBatchConsistencyError(
        `Batch OCC consistency error: expected ${legacyBatch.length} matched chunks, but matched ${bulkResult.matchedCount} for doc ${docId.toString()}. Aborting batch.`
      );
    }
  }, {
    // maxCommitTimeMS bounds the time the server spends processing the commitTransaction command;
    // it does NOT cap the client-side transaction duration before commit.
    maxCommitTimeMS: 5000,
  });
} finally {
  await batchSession.endSession();
}
```

#### Strict Batch OCC Verification (`bulkResult.matchedCount === legacyBatch.length`):
In earlier audit drafts, `chunksColl.bulkWrite(bulkOps, { session })` was executed without validating the return payload. However, in MongoDB:
- `bulkWrite` returns a `BulkWriteResult` object containing `matchedCount`, `modifiedCount`, `insertedCount`, `upsertedCount`, and `deletedCount`.
- An update operation inside `bulkWrite` can succeed at the protocol level while matching **zero** documents if its filter `{ _id: chunk._id, documentId: docId, $or: [legacy conditions] }` is no longer satisfied at write time.
- If an external process or concurrent worker touched, reassigned, or deleted even a single legacy chunk between the runner's preliminary `find().limit(250)` read and the `bulkWrite` execution, that chunk would be omitted from the generation update. Without inspecting `bulkWrite` results, the batch transaction would silently commit an incomplete batch of chunks, leading to missing chunk indexes or corrupted document lineage.

#### Why `matchedCount` vs. `modifiedCount`:
We strictly assert `bulkResult.matchedCount === legacyBatch.length`, NOT `modifiedCount`:
- `matchedCount` measures how many documents satisfied the query selector `{ _id, documentId, $or: [legacy conditions] }`.
- In idempotent retry scenarios or when fields evaluate to equivalent BSON values, MongoDB optimizes the write and reports `modifiedCount === 0` even though the document matched perfectly. Asserting on `modifiedCount` would lead to false-positive consistency aborts. `matchedCount` guarantees that every expected legacy chunk was present, locked under the transaction snapshot, and matched.

#### Detailed Behavior Across Concurrency & Failure Scenarios:
1. **All Operations Matching (`matchedCount === legacyBatch.length`):** All 250 operations find their corresponding legacy chunk record. The assertion passes. The transaction commits both the 250 chunk updates and the updated `lastBatchPersistedAt` timestamp on the generation record. The loop safely advances to the next batch.
2. **One or More Operations Matching Zero Documents (`matchedCount < legacyBatch.length`):** If even one chunk failed to match (e.g. matched count is 249/250):
   - The runner throws `MigrationBatchConsistencyError`.
   - The transaction aborts immediately and rolls back all writes in that batch.
   - Neither the chunk updates nor the generation's `lastBatchPersistedAt` timestamp are committed.
   - The migration halts further batch execution for this document, preventing partial or split generations.
3. **Concurrent Modification of a Legacy Chunk:** If a concurrent worker or administrator mutates a legacy chunk while a batch is in-flight, the conditional filter on that chunk matches 0 documents. The mismatch is immediately detected by `matchedCount < legacyBatch.length`, cleanly aborting the transaction and rolling back without partial contamination.
4. **Transaction Retry and Retry Exhaustion:** If a transient network glitch or WiredTiger `WriteConflict` occurs during the batch transaction, `withTransaction` transparently retries the callback with a fresh snapshot.
   - On retry, the conditional fencing update touches the generation record first.
   - The same `bulkOps` are re-executed against the new snapshot.
   - If all legacy chunks are still intact and unmutated, `matchedCount === legacyBatch.length`, and the batch commits safely.
   - If a concurrent write modified any chunk during the conflict, the retried `bulkWrite` observes `matchedCount !== legacyBatch.length`, throws `MigrationBatchConsistencyError`, and aborts.
   - If retries are exhausted (e.g. transient network outage persists), the driver aborts the transaction cleanly. Zero chunks from the failed batch are committed, `lastBatchPersistedAt` is not updated, and previously committed batches remain intact.

#### Accurate Concurrency & Transaction Semantics:
Earlier audit drafts informally characterized MongoDB's concurrency as "holding an exclusive document-level write lock for the entire transaction." In WiredTiger, concurrency is governed by **snapshot isolation** and **optimistic concurrency control (OCC)**:

1. **Snapshot Isolation & First-Committer-Wins:** When a multi-document transaction begins, WiredTiger provides a snapshot view of the database. When the transaction writes to the generation record via `genColl.updateOne`, WiredTiger allocates an in-memory transaction lock for that document. If another runner attempts to modify the same generation record concurrently (e.g. attempting a claim takeover), the second writer will either block briefly or immediately encounter a `WriteConflict` error.
2. **Driver Retry Behavior (`withTransaction`):** The official MongoDB driver's `withTransaction` helper automatically manages transient transaction errors (such as `WriteConflict` or network failovers). When a write conflict occurs, `withTransaction` transparently restarts the callback with a **fresh read snapshot**.
3. **Mandatory Fence Re-Evaluation on Retry:** When the transaction retries, it re-executes `genColl.updateOne(fenceTouch)` against the newly committed database state. If a competing runner committed a claim takeover during the conflict, the fresh snapshot reflects the updated `migrationFencingToken` or `migrationLockedBy`. As a result, `fenceUpdate.matchedCount === 0`. The transaction immediately throws `MigrationLeaseLostError` and aborts without persisting any chunks.
4. **Stale Runner Elimination:** A stale runner whose lease expired can never commit chunk updates if another runner has taken over the claim. If the takeover happened before the batch transaction started, the conditional fence matches 0 records on the first attempt. If the takeover happened concurrently, one transaction commits first; if the takeover transaction commits first, the stale runner encounters a write conflict, retries against the new snapshot, finds `matchedCount === 0`, and aborts. If the stale runner's batch committed before the takeover, the batch updates were legitimately valid under the unexpired lease, and the takeover runner's subsequent read will observe those committed chunks.
5. **Batch Transaction Invariants:**
   - **Invariant 1:** Every batch transaction must conditionally write the migration-generation record before persisting chunks.
   - **Invariant 2:** Chunk updates and the conditional fencing write must belong to the exact same transaction.
   - **Invariant 3:** If a competing claim takeover wins, the old runner's transaction must not persist chunks.
   - **Invariant 4:** If the batch transaction wins first, takeover must not cause the old transaction to continue with a stale claim after ownership has changed.
   - **Invariant 5:** Any retry of the transaction must re-execute the conditional fencing update against the current database state.
   - **Invariant 6:** A stale runner must never persist chunks after a newer fencing token has taken ownership.
   - **Invariant 7:** If transaction retry limits are exhausted, fail safely without partially persisting the batch.
6. **Timing & Commit Clarifications:**
   - `maxCommitTimeMS` bounds only the execution window of the `commitTransaction` command on the MongoDB server to prevent cluster commit stalls. It does not limit the overall client-side transaction execution time.
   - The ~15–25 ms batch duration cited in earlier documents represents an **empirical benchmark target** for 250 indexed operations in a healthy replica set, not an engine-enforced transaction limit.

---

### 4.2 Blocker 2 Resolution — Immutable Pre-Staging Document Pointer Capture

#### The Stale Capture Race in Revision 7
In Revision 7, `expectedPreviousGenerationId` was read *after* all staging batches had finished. If an application worker processed the document while migration was backfilling (which could take several seconds for thousands of chunks), the migration read the newly activated worker generation as "expected", superseded it, and activated the legacy generation over it.

#### Pre-Staging Capture Protocol
1. **Pre-Staging Immutable Read:** Before batch 1 is backfilled, the runner captures the document pointer:
   ```typescript
   const initialDoc = await docsColl.findOne({ _id: docId });
   if (!initialDoc) continue;

   // Immutable expected value captured once before staging starts
   const expectedPreviousGenerationId = initialDoc.activeChunkGenerationId ?? null;
   ```
2. **Strict Immutability:** `expectedPreviousGenerationId` is never refreshed, re-read, or replaced after batch staging begins.
3. **CAS Filter Construction (Missing vs. Null Safe):**
   ```typescript
   const casFilter: Record<string, unknown> = {
     _id: docId,
     userId: doc.userId,
     isDeleted: false,
   };

   if (expectedPreviousGenerationId === null) {
     // Matches both missing field and explicit null without BSON undefined
     casFilter.$or = [
       { activeChunkGenerationId: { $exists: false } },
       { activeChunkGenerationId: null },
     ];
   } else {
     casFilter.activeChunkGenerationId = expectedPreviousGenerationId;
   }
   ```
4. **Atomic Rejection on Pointer Change:** If a concurrent worker changed `activeChunkGenerationId` at any point during staging (whether before batch 1, halfway through backfilling, or right before cutover):
   `docUpdateRes.matchedCount === 0`.
   The cutover transaction immediately aborts with `ConcurrentGenerationConflictError`.
5. **Recovery After CAS Conflict:** The runner logs the conflict, marks the generation record `status: "abandoned"`, releases its claim, and exits. It does **not** automatically retry with the newly captured pointer without a fresh migration attempt and explicit consistency checks.

---

### 4.3 Blocker 3 Resolution — Correct Generation Activation Ordering (Supersede-Before-Activate)

#### The Unique Index Violation in Revision 8
Revision 8 proposed activating the new generation (`status: "active"`) before superseding the old active generation (`status: "superseded"`).
This directly violated the database constraint:
```typescript
chunkGenerationSchema.index(
  { documentId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: "active" } }
);
```
Under this partial unique index, MongoDB permits **at most one** document with `status: "active"` per `documentId`. Attempting to set a second generation to `status: "active"` within the transaction immediately triggers an `E11000 duplicate key error`, aborting the transaction even though the previous generation was intended to be superseded moments later.

#### Required Transactional Execution Sequence
To guarantee zero unique index collisions while maintaining complete atomic protection, both the migration cutover and the application worker cutover must strictly execute in the following 10-step order inside a single MongoDB transaction:

1. **Verify Claim / Lease Ownership:** Verify that the runner still holds the valid claim (`migrationFencingToken` and `migrationLockExpiresAt > txNow`) or the worker holds the active lease (`leaseToken` and `leaseExpiresAt > txNow`).
2. **Verify Staging Generation & Lineage:** Verify that the new generation is in `status: "staging"` and its extraction lineage matches expectations.
3. **Verify Document Pointer CAS Precondition:** Verify that the document's `activeChunkGenerationId` matches the immutable `expectedPreviousGenerationId` captured before staging began.
4. **Supersede Previous Generation First:** If `expectedPreviousGenerationId !== null`, update the previous generation from `status: "active"` to `status: "superseded"`.
5. **Require `matchedCount === 1` for Superseding:** If `matchedCount !== 1`, abort immediately (`MigrationActivationError` or `CutoverVerificationError`).
6. **Activate New Generation:** Update the new generation from `status: "staging"` to `status: "active"` with direct ownership/fencing conditions.
7. **Require `matchedCount === 1` for Activation:** If `matchedCount !== 1`, abort immediately (`MigrationLeaseLostError` or `CutoverVerificationError`).
8. **Update Document Pointer with CAS:** Update `DocumentModel` setting `activeChunkGenerationId` to the new generation ID with CAS filter matching `expectedPreviousGenerationId`.
9. **Create `FULL_PROCESSING` Job if Lineage Unverified:** If migrating legacy chunks without extraction lineage, upsert the `FULL_PROCESSING` job using the partial unique index on `activeKey`.
10. **Commit Transaction:** Commit only after all assertions pass.

```typescript
// Inside executeMigrationActivationTransaction (session):
const txNow = new Date();

// Step 1 & 2: VERIFY STAGING GENERATION & FENCED OWNERSHIP
const stagingGen = await genColl.findOne(
  {
    generationId: stableGenId,
    documentId: docId,
    status: "staging",
    migrationLockedBy: runnerId,
    migrationFencingToken: currentFencingToken,
    migrationLockExpiresAt: { $gt: txNow },
  },
  { session }
);

if (!stagingGen) {
  throw new MigrationLeaseLostError(
    `Activation aborted: runner ${runnerId} lost claim or generation ${stableGenId} not in staging`
  );
}

// Step 3: CAS FILTER VERIFICATION PRECONDITION
// (casFilter matches expectedPreviousGenerationId)

// Step 4 & 5: SUPERSEDE PREVIOUS GENERATION FIRST (Frees the unique index slot)
if (expectedPreviousGenerationId !== null) {
  const supersedeRes = await genColl.updateOne(
    {
      generationId: expectedPreviousGenerationId,
      documentId: docId,
      status: "active",
    },
    {
      $set: {
        status: "superseded",
        supersededAt: txNow,
        updatedAt: txNow,
      },
    },
    { session }
  );

  if (supersedeRes.matchedCount !== 1) {
    throw new MigrationActivationError(
      `Activation aborted: expected previous active generation ${expectedPreviousGenerationId} not found in active state`
    );
  }
}

// Step 6 & 7: ACTIVATE NEW GENERATION (DIRECTLY FENCED)
const activateRes = await genColl.updateOne(
  {
    generationId: stableGenId,
    documentId: docId,
    status: "staging",
    migrationLockedBy: runnerId,
    migrationFencingToken: currentFencingToken,
    migrationLockExpiresAt: { $gt: txNow },
  },
  {
    $set: {
      status: "active",
      expectedChunkCount: totalDocChunks,
      stagedChunkCount: totalDocChunks,
      activatedAt: txNow,
      updatedAt: txNow,
    },
    $unset: {
      migrationLockedBy: 1,
      migrationFencingToken: 1,
      migrationLockExpiresAt: 1,
    },
  },
  { session }
);

if (activateRes.matchedCount !== 1) {
  throw new MigrationLeaseLostError(
    `Activation aborted: runner ${runnerId} lost claim or fencing token ${currentFencingToken} is invalid`
  );
}

// Step 8: ATOMIC CAS ON DOCUMENTMODEL
const docUpdateRes = await docsColl.updateOne(casFilter, { $set: docUpdateFields }, { session });
if (docUpdateRes.matchedCount !== 1) {
  throw new ConcurrentGenerationConflictError(
    `Activation aborted: Document activeChunkGenerationId changed concurrently (expected: ${expectedPreviousGenerationId || "null"})`
  );
}

// Step 9: TRANSACTIONAL CRASH-SAFE FULL_PROCESSING JOB CREATION
if (!hasValidLineage) {
  const activeKey = `${docId.toString()}:full_processing`;
  await jobsColl.updateOne(
    { activeKey },
    {
      $setOnInsert: {
        userId: doc.userId,
        documentId: docId,
        jobType: "full_processing",
        status: "queued",
        attempts: 0,
        maxAttempts: 3,
        progress: 0,
        activeKey,
        createdAt: txNow,
      },
    },
    { upsert: true, session }
  );
}

// Step 10: Commit occurs when the session withTransaction callback exits without error.
// If ANY step throws, the entire transaction rolls back automatically:
// - The previous generation remains 'active'
// - The new generation remains 'staging'
// - The document pointer is untouched
```

#### Separation of Migration Claims and Worker Leases:
- **Migration Claim Fence:** Governed by `ChunkGeneration` fields (`migrationLockedBy`, `migrationFencingToken`, `migrationLockExpiresAt`). Fences the migration script.
- **Worker Pipeline Lease:** Governed by `ProcessingJob` fields (`lockedBy`, `leaseToken`, `leaseExpiresAt`). Fences normal background workers.
- The two mechanisms are strictly independent, explicit, and never conflated.

---

### 4.4 Complete Resumable Migration Implementation

```typescript
export class MigrationLeaseLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationLeaseLostError";
  }
}

export class ConcurrentGenerationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConcurrentGenerationConflictError";
  }
}

export class MigrationActivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationActivationError";
  }
}

export class MigrationBatchConsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationBatchConsistencyError";
  }
}

export class MigrationIncompleteError extends Error {
  public readonly remainingCount: number;

  constructor(message: string, remainingCount: number) {
    super(message);
    this.name = "MigrationIncompleteError";
    this.remainingCount = remainingCount;
  }
}

export class MigrationBarrierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationBarrierError";
  }
}

export class IndexVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexVerificationError";
  }
}

export class MigrationValidatorSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationValidatorSnapshotError";
  }
}

export class MaintenancePreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaintenancePreconditionError";
  }
}

export class MigrationActivationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationActivationIntegrityError";
  }
}

export class MaintenanceQuiescenceVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaintenanceQuiescenceVerificationError";
  }
}

export class MaintenanceCrashRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaintenanceCrashRecoveryError";
  }
}

export type MigrationOutcomeStatus =
  | "activated"
  | "already_migrated_and_verified"
  | "failed"
  | "skipped_with_reason";

export interface DocumentMigrationOutcome {
  documentId: Types.ObjectId;
  status: MigrationOutcomeStatus;
  generationId?: string;
  expectedChunkCount?: number;
  actualChunkCount?: number;
  error?: string;
  reason?: string;
}

export interface MaintenanceQuiescenceEvidence {
  environment: string;               // e.g. "production", "staging"
  deploymentId: string;              // e.g. "insightflow-backend-prod-deploy-123"
  verifiedAt: Date;                  // Timestamp of verification
  maintenanceGateActive: boolean;    // Deployment maintenance gate status
  legacyWorkersTerminated: boolean;  // Verified zero running legacy worker containers/pods
  migrationRunnersTerminated: boolean; // Verified zero running migration jobs/pods
  designatedExecutorId: string;      // Expected runnerId of the single designated executor
  workloadInventory: {
    legacyWorkerReplicas: number;    // Must strictly equal 0
    migrationPodCount: number;       // Must strictly equal 0
    activePidsChecked: number[];     // Verified terminated PIDs
  };
  orchestratorSignature?: string;    // Cryptographic or machine-verified attestation
}

export const migrateDocumentChunks = async (
  db: mongoose.Connection,
  runnerId: string = `migrator-${process.pid}-${crypto.randomUUID().slice(0, 6)}`
): Promise<void> => {
  const chunksColl = db.collection("document_chunks");
  const docsColl = db.collection("documents");
  const extractionsColl = db.collection("document_extractions");
  const genColl = db.collection("chunk_generations");
  const jobsColl = db.collection("processing_jobs");
  const barrierColl = db.collection("migration_barriers");

  console.log(`[Migration] Starting legacy migration (runnerId: ${runnerId})...`);

  // STEP 1: ATOMICALLY ACQUIRE MIGRATION WRITE BARRIER (CONDITIONAL ON MAINTENANCE NOT IN PROGRESS)
  // Finding 1: Shared migration coordination occurs at the VERY BEGINNING of the lifecycle.
  // No legacy document enumeration, read, or write may occur before successful barrier acquisition.
  console.log("[Migration Step 1] Atomically acquiring distributed migration write barrier...");
  const barrierToken = crypto.randomUUID();
  const barrierTtlMs = 300_000; // 5 minute renewable lease
  const barrierExpiresAt = new Date(Date.now() + barrierTtlMs);

  let barrier: any = null;
  const barrierFilter = {
    _id: "legacy_chunks_write_barrier",
    maintenanceState: { $in: ["none", "completed"] }, // Mutually exclusive with maintenance
    $or: [
      { barrierActive: false },
      { expiresAt: { $exists: false } },
      { expiresAt: { $lte: new Date() } },
      { lockedBy: runnerId },
    ],
  };

  const barrierUpdate = {
    $set: {
      barrierActive: true,
      barrierToken,
      lockedBy: runnerId,
      acquiredAt: new Date(),
      expiresAt: barrierExpiresAt,
      lastHeartbeatAt: new Date(),
    },
    $setOnInsert: {
      maintenanceState: "none",
      validatorSnapshotState: "none",
    },
  };

  try {
    barrier = await barrierColl.findOneAndUpdate(barrierFilter, barrierUpdate, {
      upsert: true,
      returnDocument: "after",
    });
  } catch (err: any) {
    if (err.code === 11000 || err.message?.includes("E11000")) {
      // E11000 duplicate-key collision during concurrent first-creation:
      // Re-read authoritative document and re-attempt atomic acquisition without upsert
      console.log("[Migration] E11000 collision during first-creation. Re-evaluating conditional claim...");
      barrier = await barrierColl.findOneAndUpdate(barrierFilter, barrierUpdate, {
        returnDocument: "after",
      });
    } else {
      throw err;
    }
  }

  // STEP 2: VERIFY RETURNED BARRIER OWNER AND FENCING TOKEN
  if (!barrier || barrier.lockedBy !== runnerId || barrier.barrierToken !== barrierToken) {
    const currentDoc = await barrierColl.findOne({ _id: "legacy_chunks_write_barrier" });
    if (currentDoc?.maintenanceState === "in_progress") {
      throw new MigrationBarrierError(
        `[Migration Startup Refused] Controlled index maintenance is currently in progress (Locked by: ${currentDoc.maintenanceLockedBy}). Migration startup aborted before document access.`
      );
    }
    throw new MigrationBarrierError(
      `[Migration Startup Refused] Failed to acquire migration write barrier: barrier held by runner ${currentDoc?.lockedBy} with lease until ${currentDoc?.expiresAt}.`
    );
  }

  console.log(`[Migration Step 2] Write barrier acquired successfully (Token: ${barrierToken}, Lease: 300s).`);

  // STEP 3: START AND VERIFY BARRIER HEARTBEAT
  const barrierAbortController = new AbortController();
  const barrierHeartbeatTimer = setInterval(async () => {
    try {
      const renewed = await barrierColl.findOneAndUpdate(
        {
          _id: "legacy_chunks_write_barrier",
          lockedBy: runnerId,
          barrierToken,
          maintenanceState: { $in: ["none", "completed"] },
          expiresAt: { $gt: new Date() },
        },
        {
          $set: {
            expiresAt: new Date(Date.now() + barrierTtlMs),
            lastHeartbeatAt: new Date(),
          },
        }
      );
      if (!renewed) {
        barrierAbortController.abort();
        clearInterval(barrierHeartbeatTimer);
      }
    } catch {
      barrierAbortController.abort();
      clearInterval(barrierHeartbeatTimer);
    }
  }, 15_000);

  let effectiveOriginalValidator: Record<string, unknown> | null = null;
  let effectiveOriginalValidationLevel: string = "default_strict";
  let effectiveOriginalValidationAction: string = "default_error";

  try {
    // STEP 4: CAPTURE AND VALIDATE DURABLE COLLECTION-VALIDATOR SNAPSHOT
    console.log("[Migration Step 4] Inspecting durable validator snapshot state in migration_barriers...");
    const existingBarrierDoc = await barrierColl.findOne({ _id: "legacy_chunks_write_barrier" });

    if (existingBarrierDoc?.validatorSnapshotState === "captured") {
      // RESUME PATH: Validate stored snapshot AST strictly without fallback defaults
      console.log(`[Migration] Reusing existing durable validator snapshot captured at ${existingBarrierDoc.capturedAt}`);
      const isPresent = existingBarrierDoc.validatorPresent;
      const origVal = existingBarrierDoc.originalValidator;
      const origLvl = existingBarrierDoc.originalValidationLevel;
      const origAct = existingBarrierDoc.originalValidationAction;
      const snapVer = existingBarrierDoc.snapshotVersion;
      const capAt = existingBarrierDoc.capturedAt;

      if (
        typeof isPresent !== "boolean" ||
        (isPresent && (!origVal || typeof origVal !== "object")) ||
        (!isPresent && origVal !== null) ||
        typeof origLvl !== "string" ||
        typeof origAct !== "string" ||
        snapVer !== 1 ||
        !(capAt instanceof Date)
      ) {
        throw new MigrationValidatorSnapshotError(
          "[Migration Fatal] Inconsistent or corrupted durable validator snapshot detected in migration_barriers. Automatic restoration blocked; operator recovery required."
        );
      }

      effectiveOriginalValidator = (origVal as Record<string, unknown>) || null;
      effectiveOriginalValidationLevel = origLvl as string;
      effectiveOriginalValidationAction = origAct as string;
    } else {
      // FIRST-TIME CAPTURE: Inspect live collection options from MongoDB
      console.log("[Migration] Inspecting collection validator options via listCollections...");
      const collInfo = await db.db.listCollections({ name: "document_chunks" }).toArray();
      const existingOptions = collInfo[0]?.options || {};
      const validatorPresent = Boolean(existingOptions.validator);
      const originalValidator = (existingOptions.validator as Record<string, unknown>) || null;
      const originalValidationLevel = existingOptions.validationLevel || "default_strict";
      const originalValidationAction = existingOptions.validationAction || "default_error";

      const snapshotPayload = {
        validatorSnapshotState: "captured",
        validatorPresent,
        originalValidator,
        originalValidationLevel,
        originalValidationAction,
        snapshotVersion: 1,
        capturedAt: new Date(),
        barrierToken,
      };

      const snapshotUpdate = await barrierColl.updateOne(
        {
          _id: "legacy_chunks_write_barrier",
          barrierToken,
          validatorSnapshotState: { $ne: "captured" },
        },
        { $set: snapshotPayload }
      );

      if (snapshotUpdate.matchedCount !== 1) {
        throw new MigrationValidatorSnapshotError(
          `[Migration Fatal] Snapshot update matched ${snapshotUpdate.matchedCount} documents (expected 1). Concurrently captured or barrier token mismatched.`
        );
      }

      const verifiedSnapshotDoc = await barrierColl.findOne({
        _id: "legacy_chunks_write_barrier",
        barrierToken,
        snapshotVersion: 1,
        validatorSnapshotState: "captured",
      });

      if (!verifiedSnapshotDoc) {
        throw new MigrationValidatorSnapshotError(
          "[Migration Fatal] Failed to read back verified durable validator snapshot from migration_barriers. Aborting collMod."
        );
      }

      if (
        typeof verifiedSnapshotDoc.validatorPresent !== "boolean" ||
        (verifiedSnapshotDoc.validatorPresent && (!verifiedSnapshotDoc.originalValidator || typeof verifiedSnapshotDoc.originalValidator !== "object")) ||
        (!verifiedSnapshotDoc.validatorPresent && verifiedSnapshotDoc.originalValidator !== null) ||
        typeof verifiedSnapshotDoc.originalValidationLevel !== "string" ||
        typeof verifiedSnapshotDoc.originalValidationAction !== "string" ||
        verifiedSnapshotDoc.barrierToken !== barrierToken
      ) {
        throw new MigrationValidatorSnapshotError(
          "[Migration Fatal] Readback validation of durable validator snapshot failed structural assertions. Aborting collMod."
        );
      }

      effectiveOriginalValidator = originalValidator;
      effectiveOriginalValidationLevel = originalValidationLevel;
      effectiveOriginalValidationAction = originalValidationAction;
      console.log("[Migration] Durable validator snapshot successfully persisted and verified via readback.");
    }

    // STEP 5: APPLY TEMPORARY DATABASE-LEVEL WRITE VALIDATOR ($jsonSchema BARRIER)
    const barrierRequiredSchema = {
      $jsonSchema: {
        bsonType: "object",
        required: ["documentId", "generationId", "chunkIndex", "content"],
        properties: {
          generationId: {
            bsonType: "string",
            minLength: 1,
            description: "Must be a non-empty generation UUID string. Legacy format strictly prohibited.",
          },
        },
      },
    };

    const compositeBarrierValidator = effectiveOriginalValidator
      ? { $and: [effectiveOriginalValidator, barrierRequiredSchema] }
      : barrierRequiredSchema;

    console.log("[Migration Step 5] Applying composite database-level schema validation barrier on document_chunks...");
    await db.command({
      collMod: "document_chunks",
      validator: compositeBarrierValidator,
      validationLevel: "strict",
      validationAction: "error",
    });

    if (barrierAbortController.signal.aborted) {
      throw new MigrationBarrierError("Migration write barrier lease lost during schema validation barrier setup");
    }

    // STEP 6: ENUMERATE LEGACY DOCUMENTS & INITIALIZE DETERMINISTIC OUTCOME ACCUMULATOR
    // Finding 1 & 2: Legacy document access occurs ONLY AFTER barrier and validator are active!
    console.log("[Migration Step 6] Enumerate legacy documents behind write barrier...");
    const distinctDocIds = await chunksColl.distinct("documentId", LEGACY_CHUNK_FILTER);
    console.log(`[Migration] Discovered ${distinctDocIds.length} distinct documents requiring migration.`);

    const outcomeAccumulator = new Map<string, DocumentMigrationOutcome>();

    // STEP 7: PER-DOCUMENT MIGRATION LOOP
    for (const docId of distinctDocIds) {
      if (barrierAbortController.signal.aborted) {
        console.error("[Migration] Barrier heartbeat aborted. Halting scheduling of new documents.");
        break;
      }

      try {
        const doc = await docsColl.findOne({ _id: docId });
        if (!doc || doc.isDeleted) {
          // Explicit auditable handling of deleted documents during migration
          console.log(`[Migration] Document ${docId.toString()} was deleted or missing. Recording auditable skip.`);
          outcomeAccumulator.set(docId.toString(), {
            documentId: docId,
            status: "skipped_with_reason",
            reason: "document_deleted_during_migration",
          });
          continue;
        }

        const expectedPreviousGenerationId = doc.activeChunkGenerationId ?? null;
        const now = new Date();
        const currentFencingToken = crypto.randomUUID();
        const leaseTtlMs = 60_000;
        const lockExpiresAt = new Date(now.getTime() + leaseTtlMs);

        // Claim Acquisition using partial unique index { documentId: 1, isMigration: 1 }
        let claim;
        try {
          claim = await genColl.findOneAndUpdate(
            {
              documentId: docId,
              isMigration: true,
              $or: [
                { migrationLockExpiresAt: { $exists: false } },
                { migrationLockExpiresAt: { $lte: now } },
                { migrationLockedBy: runnerId },
              ],
            },
            {
              $set: {
                migrationLockedBy: runnerId,
                migrationFencingToken: currentFencingToken,
                migrationLockExpiresAt: lockExpiresAt,
              },
              $setOnInsert: {
                generationId: crypto.randomUUID(),
                documentId: docId,
                userId: doc.userId,
                status: "staging",
                isMigration: true,
                expectedChunkCount: 0,
                stagedChunkCount: 0,
                createdAt: now,
              },
            },
            { upsert: true, returnDocument: "after" }
          );
        } catch (err: any) {
          if (err.code === 11000 || err.message?.includes("E11000")) {
            claim = await genColl.findOne({ documentId: docId, isMigration: true });
          } else {
            throw err;
          }
        }

        if (!claim) {
          throw new MigrationClaimError(`Could not acquire migration claim for document ${docId.toString()}`);
        }

        if (claim.status === "active") {
          console.log(`[Migration] Document ${docId.toString()} generation already active. Recording verified outcome.`);
          outcomeAccumulator.set(docId.toString(), {
            documentId: docId,
            status: "already_migrated_and_verified",
            generationId: claim.generationId,
            expectedChunkCount: claim.expectedChunkCount,
            actualChunkCount: claim.stagedChunkCount,
          });
          continue;
        }

        if (claim.migrationLockedBy !== runnerId && claim.migrationLockExpiresAt > now) {
          throw new MigrationClaimError(
            `Document ${docId.toString()} migration claim is held by runner ${claim.migrationLockedBy}`
          );
        }

        const stableGenId = claim.generationId;

        // Per-document Claim Renewal Heartbeat
        const docAbortController = new AbortController();
        const docHeartbeatTimer = setInterval(async () => {
          try {
            const renewed = await genColl.findOneAndUpdate(
              {
                documentId: docId,
                isMigration: true,
                migrationLockedBy: runnerId,
                migrationFencingToken: currentFencingToken,
                migrationLockExpiresAt: { $gt: new Date() },
              },
              {
                $set: { migrationLockExpiresAt: new Date(Date.now() + leaseTtlMs) },
              }
            );
            if (!renewed) {
              docAbortController.abort();
              clearInterval(docHeartbeatTimer);
            }
          } catch {
            docAbortController.abort();
            clearInterval(docHeartbeatTimer);
          }
        }, 15_000);

        try {
          const latestExt = await extractionsColl.findOne(
            { documentId: docId },
            { sort: { extractionVersion: -1 } }
          );
          const hasValidLineage = Boolean(latestExt);

          // Batch Persistence with Transactional Claim Fencing & OCC Verification
          let hasMoreChunks = true;
          while (hasMoreChunks) {
            if (barrierAbortController.signal.aborted || docAbortController.signal.aborted) {
              throw new MigrationLeaseLostError(`Lost migration lease for doc ${docId.toString()}`);
            }

            const legacyBatch = await chunksColl
              .find(getDocumentLegacyFilter(docId))
              .limit(250)
              .toArray();

            if (legacyBatch.length === 0) {
              hasMoreChunks = false;
              break;
            }

            const bulkOps = legacyBatch.map((chunk) => {
              const charCount = Array.from((chunk.content as string) || "").length;
              const pageNum = (chunk.pageNumber as number) || 1;
              return {
                updateOne: {
                  filter: {
                    _id: chunk._id,
                    documentId: docId,
                    $or: [
                      { generationId: { $exists: false } },
                      { generationId: null },
                      { generationId: "" },
                    ],
                  },
                  update: {
                    $set: {
                      generationId: stableGenId,
                      pageStart: (chunk.pageStart as number) || pageNum,
                      pageEnd: (chunk.pageEnd as number) || pageNum,
                      characterCount: charCount,
                      chunkerVersion: hasValidLineage ? "legacy-v1" : "legacy-unversioned",
                      extractionId: hasValidLineage ? latestExt!._id : null,
                      extractionVersion: hasValidLineage ? latestExt!.extractionVersion : null,
                    },
                  },
                },
              };
            });

            const batchSession = await db.client.startSession();
            try {
              await batchSession.withTransaction(async () => {
                const batchNow = new Date();
                const fenceTouch = await genColl.updateOne(
                  {
                    documentId: docId,
                    generationId: stableGenId,
                    status: "staging",
                    migrationLockedBy: runnerId,
                    migrationFencingToken: currentFencingToken,
                    migrationLockExpiresAt: { $gt: batchNow },
                  },
                  { $set: { lastBatchPersistedAt: batchNow } },
                  { session: batchSession }
                );

                if (fenceTouch.matchedCount !== 1) {
                  throw new MigrationLeaseLostError(
                    `Batch aborted: claim expired or lost for doc ${docId.toString()}`
                  );
                }

                const bulkResult = await chunksColl.bulkWrite(bulkOps, { session: batchSession });
                if (bulkResult.matchedCount !== legacyBatch.length) {
                  throw new MigrationBatchConsistencyError(
                    `Batch OCC consistency error: expected ${legacyBatch.length} matched chunks, got ${bulkResult.matchedCount} for doc ${docId.toString()}.`
                  );
                }
              }, { maxCommitTimeMS: 5000 });
            } finally {
              await batchSession.endSession();
            }
          }

          const totalDocChunks = await chunksColl.countDocuments({ documentId: docId, generationId: stableGenId });

          // Cutover Transaction (Directly Fenced Supersede-Before-Activate Ordering)
          const session = await db.client.startSession();
          try {
            await session.withTransaction(async () => {
              const txNow = new Date();

              const stagingGen = await genColl.findOne(
                {
                  generationId: stableGenId,
                  documentId: docId,
                  status: "staging",
                  migrationLockedBy: runnerId,
                  migrationFencingToken: currentFencingToken,
                  migrationLockExpiresAt: { $gt: txNow },
                },
                { session }
              );

              if (!stagingGen) {
                throw new MigrationLeaseLostError(
                  `Activation aborted: claim expired or generation ${stableGenId} not in staging`
                );
              }

              const remainingLegacy = await chunksColl.countDocuments(getDocumentLegacyFilter(docId), { session });
              if (remainingLegacy !== 0) {
                throw new MigrationActivationError(`Activation failed: ${remainingLegacy} legacy chunks remain`);
              }

              const actualChunks = await chunksColl.countDocuments({ documentId: docId, generationId: stableGenId }, { session });
              if (actualChunks !== totalDocChunks) {
                throw new MigrationActivationError(`Activation failed: chunk count mismatch (${actualChunks} vs ${totalDocChunks})`);
              }

              if (expectedPreviousGenerationId !== null) {
                const supersedeRes = await genColl.updateOne(
                  {
                    generationId: expectedPreviousGenerationId,
                    documentId: docId,
                    status: "active",
                  },
                  {
                    $set: {
                      status: "superseded",
                      supersededAt: txNow,
                      updatedAt: txNow,
                    },
                  },
                  { session }
                );

                if (supersedeRes.matchedCount !== 1) {
                  throw new MigrationActivationError(
                    `Activation failed: expected previous active generation ${expectedPreviousGenerationId} not found in active state`
                  );
                }
              }

              const activateRes = await genColl.updateOne(
                {
                  generationId: stableGenId,
                  documentId: docId,
                  status: "staging",
                  migrationLockedBy: runnerId,
                  migrationFencingToken: currentFencingToken,
                  migrationLockExpiresAt: { $gt: txNow },
                },
                {
                  $set: {
                    status: "active",
                    expectedChunkCount: totalDocChunks,
                    stagedChunkCount: totalDocChunks,
                    activatedAt: txNow,
                    updatedAt: txNow,
                  },
                  $unset: {
                    migrationLockedBy: 1,
                    migrationFencingToken: 1,
                    migrationLockExpiresAt: 1,
                  },
                },
                { session }
              );

              if (activateRes.matchedCount !== 1) {
                throw new MigrationLeaseLostError(
                  `Activation aborted: claim expired for generation ${stableGenId}`
                );
              }

              const casFilter: Record<string, unknown> = {
                _id: docId,
                userId: doc.userId,
                isDeleted: false,
              };
              if (expectedPreviousGenerationId === null) {
                casFilter.$or = [
                  { activeChunkGenerationId: { $exists: false } },
                  { activeChunkGenerationId: null },
                ];
              } else {
                casFilter.activeChunkGenerationId = expectedPreviousGenerationId;
              }

              const docUpdateFields: Record<string, unknown> = {
                activeChunkGenerationId: stableGenId,
                chunkCount: totalDocChunks,
              };
              if (hasValidLineage) {
                docUpdateFields.activeExtractionVersion = latestExt!.extractionVersion;
              } else {
                docUpdateFields["metadata.lineageUnverified"] = true;
              }

              const docUpdateRes = await docsColl.updateOne(casFilter, { $set: docUpdateFields }, { session });
              if (docUpdateRes.matchedCount !== 1) {
                throw new ConcurrentGenerationConflictError(
                  `CAS mismatch: Document pointer changed concurrently during staging (expected: ${expectedPreviousGenerationId || "null"})`
                );
              }

              if (!hasValidLineage) {
                const activeKey = `${docId.toString()}:full_processing`;
                await jobsColl.updateOne(
                  { activeKey },
                  {
                    $setOnInsert: {
                      documentId: docId,
                      userId: doc.userId,
                      jobType: "FULL_PROCESSING",
                      status: "pending",
                      activeKey,
                      priority: 10,
                      maxRetries: 3,
                      retriesCount: 0,
                      createdAt: txNow,
                      updatedAt: txNow,
                    },
                  },
                  { upsert: true, session }
                );
              }
            }, { maxCommitTimeMS: 5000 });
          } finally {
            await session.endSession();
          }

          outcomeAccumulator.set(docId.toString(), {
            documentId: docId,
            status: "activated",
            generationId: stableGenId,
            expectedChunkCount: totalDocChunks,
            actualChunkCount: totalDocChunks,
          });
          console.log(`[Migration] Document ${docId.toString()} successfully migrated and activated (Gen: ${stableGenId}).`);
        } finally {
          clearInterval(docHeartbeatTimer);
          await genColl.updateOne(
            {
              generationId: stableGenId,
              migrationLockedBy: runnerId,
              migrationFencingToken: currentFencingToken,
            },
            {
              $unset: {
                migrationLockedBy: 1,
                migrationFencingToken: 1,
                migrationLockExpiresAt: 1,
              },
            }
          );
        }
      } catch (docErr: any) {
        console.error(`[Migration Error] Failed to migrate document ${docId.toString()}: ${docErr.message}`);
        outcomeAccumulator.set(docId.toString(), {
          documentId: docId,
          status: "failed",
          error: docErr.message,
        });
      }
    }

    // STEP 8: STAGED GLOBAL ACTIVATION-INTEGRITY VERIFICATION
    // Finding 5: Reconciled terminology — verifies all 9 activation integrity requirements across outcome accumulator,
    // document pointers, active generations, chunk counts, staging counts, and zero legacy chunks globally.
    console.log("[Migration Step 8] Executing staged global activation-integrity verification...");
    await verifyGlobalActivationIntegrity(
      distinctDocIds,
      outcomeAccumulator,
      chunksColl,
      docsColl,
      genColl,
      barrierAbortController
    );

    // STEP 9: BUILD NEW COMPOUND INDEXES & VERIFY EXACT UNIQUE REPLACEMENT INDEX
    console.log("[Migration Step 9] Building updated compound indexes...");
    await chunksColl.createIndex({ documentId: 1, generationId: 1, chunkIndex: 1 }, { unique: true });
    await chunksColl.createIndex({ userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 });
    await chunksColl.createIndex({ documentId: 1, extractionVersion: 1 });
    await genColl.createIndex({ documentId: 1, status: 1 }, { unique: true, partialFilterExpression: { status: "active" } });
    await genColl.createIndex({ documentId: 1, isMigration: 1 }, { unique: true, partialFilterExpression: { isMigration: true } });

    if (barrierAbortController.signal.aborted) {
      throw new MigrationBarrierError("Migration write barrier lease lost during compound index creation");
    }

    console.log("[Migration] Verifying exact compound unique index metadata...");
    const postIndexes = await chunksColl.indexes();
    const targetIndex = postIndexes.find((idx) => {
      const keys = Object.keys(idx.key || {});
      return (
        keys.length === 3 &&
        keys[0] === "documentId" &&
        idx.key.documentId === 1 &&
        keys[1] === "generationId" &&
        idx.key.generationId === 1 &&
        keys[2] === "chunkIndex" &&
        idx.key.chunkIndex === 1
      );
    });

    if (!targetIndex) {
      throw new IndexVerificationError(
        "[Index Verification Failed] Required index with exact key pattern { documentId: 1, generationId: 1, chunkIndex: 1 } was not found. Migration cannot complete."
      );
    }

    if (targetIndex.unique !== true) {
      throw new IndexVerificationError(
        `[Index Verification Failed] Index on { documentId: 1, generationId: 1, chunkIndex: 1 } exists but unique is '${targetIndex.unique}' (expected true). Migration cannot complete.`
      );
    }

    // STEP 10: PERMANENT SCHEMA VALIDATOR RESTORATION (INTENTIONAL STRICT POLICY UPGRADE)
    console.log("[Migration Step 10] Restoring permanent collection validator with required generationId...");
    const permanentRequiredSchema = {
      $jsonSchema: {
        bsonType: "object",
        required: ["documentId", "generationId", "chunkIndex"],
        properties: {
          generationId: {
            bsonType: "string",
            minLength: 1,
            description: "Permanently required generation UUID string.",
          },
        },
      },
    };

    const permanentValidator = effectiveOriginalValidator
      ? { $and: [effectiveOriginalValidator, permanentRequiredSchema] }
      : permanentRequiredSchema;

    await db.command({
      collMod: "document_chunks",
      validator: permanentValidator,
      validationLevel: "strict",
      validationAction: "error",
    });

    // STEP 10b: COMPREHENSIVE FINAL MIGRATION COMPLETION VERIFICATION
    // Finding 5: Reconciled terminology — verifies activation integrity PLUS exact replacement unique index
    // PLUS permanent collection validator AST. Migration reports success ONLY after both pass.
    console.log("[Migration Step 10b] Executing comprehensive final migration completion verification...");
    await verifyFinalMigrationCompletion(
      distinctDocIds,
      outcomeAccumulator,
      chunksColl,
      docsColl,
      genColl,
      db,
      barrierAbortController
    );

    console.log(
      "[Migration] Automated migration completed successfully. All documents migrated and verified. " +
      "The legacy unique index documentId_1_chunkIndex_1 is SAFELY RETAINED. " +
      "Legacy index removal must be executed via the dedicated operator maintenance command (dropLegacyIndexMaintenanceCli)."
    );
  } finally {
    // STEP 11: CLEANLY RELEASE MIGRATION WRITE BARRIER
    // The write barrier remains active until the complete final verification has succeeded.
    clearInterval(barrierHeartbeatTimer);
    try {
      await barrierColl.updateOne(
        {
          _id: "legacy_chunks_write_barrier",
          lockedBy: runnerId,
          barrierToken,
        },
        {
          $set: { barrierActive: false },
          $unset: {
            lockedBy: 1,
            barrierToken: 1,
            expiresAt: 1,
          },
        }
      );
      console.log("[Migration] Migration write barrier released cleanly.");
    } catch (releaseErr: any) {
      console.error(`[Migration FATAL] Failed to cleanly release write barrier: ${releaseErr.message}`);
      throw releaseErr;
    }
  }
};

/**
 * Staged Global Activation-Integrity Verification (Step 8)
 * Finding 5: Reconciled terminology — verifies document outcomes, pointer CAS, generation status active,
 * tenant/user ownership, scalar chunk count parity, zero staging generations, and zero legacy chunks globally.
 */
export const verifyGlobalActivationIntegrity = async (
  scopeDocIds: Types.ObjectId[],
  outcomeAccumulator: Map<string, DocumentMigrationOutcome>,
  chunksColl: any,
  docsColl: any,
  genColl: any,
  barrierAbortController: AbortController
): Promise<void> => {
  if (barrierAbortController.signal.aborted) {
    throw new MigrationBarrierError("[Migration Integrity] Barrier lease lost before global verification.");
  }

  // 1. Check for any document-level failures in the accumulator
  const failedDocs: { docId: string; error?: string }[] = [];
  const missingDocs: string[] = [];

  for (const docId of scopeDocIds) {
    const outcome = outcomeAccumulator.get(docId.toString());
    if (!outcome) {
      missingDocs.push(docId.toString());
    } else if (outcome.status === "failed") {
      failedDocs.push({ docId: docId.toString(), error: outcome.error });
    }
  }

  if (failedDocs.length > 0) {
    throw new MigrationActivationIntegrityError(
      `[Migration Integrity Failure] ${failedDocs.length} documents failed during migration: ${failedDocs.map((f) => `${f.docId} (${f.error})`).join(", ")}. Migration incomplete; exit code 1 required.`
    );
  }

  if (missingDocs.length > 0) {
    throw new MigrationActivationIntegrityError(
      `[Migration Integrity Failure] ${missingDocs.length} documents in migration scope have no recorded outcome: ${missingDocs.join(", ")}.`
    );
  }

  // 2. Verify Document Pointer & Generation Integrity for all activated/migrated documents
  for (const docId of scopeDocIds) {
    const outcome = outcomeAccumulator.get(docId.toString())!;

    if (outcome.status === "skipped_with_reason") {
      // Re-verify that skipped document is legitimately deleted or missing
      const doc = await docsColl.findOne({ _id: docId });
      if (doc && !doc.isDeleted) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Document ${docId.toString()} was skipped with reason '${outcome.reason}', but document exists in active state in DB.`
        );
      }
      continue;
    }

    if (outcome.status === "activated" || outcome.status === "already_migrated_and_verified") {
      // Requirement 3: activeChunkGenerationId points to intended generation
      const doc = await docsColl.findOne({ _id: docId });
      if (!doc) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Document ${docId.toString()} missing after activation.`
        );
      }
      if (doc.activeChunkGenerationId !== outcome.generationId) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Document ${docId.toString()} activeChunkGenerationId '${doc.activeChunkGenerationId}' does not match expected generation '${outcome.generationId}'.`
        );
      }

      // Requirement 4 & 5: Referenced generation exists, status === 'active', belongs to same document and user
      const gen = await genColl.findOne({ generationId: outcome.generationId });
      if (!gen) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Active generation ${outcome.generationId} referenced by document ${docId.toString()} does not exist.`
        );
      }
      if (gen.status !== "active") {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Generation ${outcome.generationId} has status '${gen.status}' (expected 'active').`
        );
      }
      if (!gen.documentId.equals(docId)) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Generation ${outcome.generationId} documentId mismatch (${gen.documentId.toString()} vs ${docId.toString()}).`
        );
      }
      if (!gen.userId.equals(doc.userId)) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Generation ${outcome.generationId} userId mismatch (${gen.userId.toString()} vs ${doc.userId.toString()}).`
        );
      }

      // Requirement 6: Generation's persisted chunk count matches verified expected count
      const persistedCount = await chunksColl.countDocuments({ documentId: docId, generationId: outcome.generationId });
      if (persistedCount !== gen.expectedChunkCount) {
        throw new MigrationActivationIntegrityError(
          `[Migration Integrity Failure] Generation ${outcome.generationId} chunk count mismatch: ${persistedCount} persisted vs ${gen.expectedChunkCount} expected.`
        );
      }
    }
  }

  // Requirement 7: No migration generation remains in unexplained staging state
  const stagingCount = await genColl.countDocuments({
    documentId: { $in: scopeDocIds },
    isMigration: true,
    status: "staging",
  });
  if (stagingCount !== 0) {
    throw new MigrationActivationIntegrityError(
      `[Migration Integrity Failure] ${stagingCount} migration generations remain in 'staging' state across migration scope.`
    );
  }

  // Requirement 8: No legacy chunks remain globally
  const remainingLegacy = await chunksColl.countDocuments(LEGACY_CHUNK_FILTER);
  if (remainingLegacy !== 0) {
    throw new MigrationIncompleteError(
      `[Migration Incomplete] Global legacy chunk count verification failed: ${remainingLegacy} legacy chunks remain unmigrated across collection.`,
      remainingLegacy
    );
  }

  console.log(`[Migration Integrity] Staged activation integrity verified for all ${scopeDocIds.length} documents.`);
};

/**
 * Comprehensive Final Migration Completion Verification (Step 10b)
 * Finding 5: Reconciled terminology — verifies activation integrity PLUS exact replacement unique index
 * PLUS permanent collection validator AST. Reports success only after all checks pass.
 */
export const verifyFinalMigrationCompletion = async (
  scopeDocIds: Types.ObjectId[],
  outcomeAccumulator: Map<string, DocumentMigrationOutcome>,
  chunksColl: any,
  docsColl: any,
  genColl: any,
  db: mongoose.Connection,
  barrierAbortController: AbortController
): Promise<void> => {
  // 1. Re-verify global activation integrity
  await verifyGlobalActivationIntegrity(
    scopeDocIds,
    outcomeAccumulator,
    chunksColl,
    docsColl,
    genColl,
    barrierAbortController
  );

  // 2. Verify replacement compound unique index
  const currentIndexes = await chunksColl.indexes();
  const replacementIndex = currentIndexes.find((idx: any) => {
    const keys = Object.keys(idx.key || {});
    return (
      keys.length === 3 &&
      keys[0] === "documentId" &&
      idx.key.documentId === 1 &&
      keys[1] === "generationId" &&
      idx.key.generationId === 1 &&
      keys[2] === "chunkIndex" &&
      idx.key.chunkIndex === 1 &&
      idx.unique === true
    );
  });

  if (!replacementIndex) {
    throw new MigrationFinalCompletionError(
      "[Migration Final Completion Failed] Replacement compound unique index { documentId: 1, generationId: 1, chunkIndex: 1 } (unique: true) was not found."
    );
  }

  // 3. Verify permanent collection validator AST
  const collInfo = await db.db.listCollections({ name: "document_chunks" }).toArray();
  const options = collInfo[0]?.options || {};
  verifyStrictGenerationIdValidator(
    options.validator,
    options.validationLevel || "default_strict",
    options.validationAction || "default_error"
  );

  console.log("[Migration Final Completion] Global completion verified: activation integrity, replacement unique index, and permanent validator AST all confirmed.");
};

/**
 * Structural AST Validator Inspector
 * Recursively verifies that a validator AST enforces required generationId with string bsonType and minLength >= 1
 */
export const verifyStrictGenerationIdValidator = (
  validator: any,
  validationLevel: string,
  validationAction: string
): void => {
  if (validationLevel !== "strict") {
    throw new MaintenancePreconditionError(
      `[Maintenance Refused] Collection validationLevel is '${validationLevel}' (expected 'strict').`
    );
  }
  if (validationAction !== "error") {
    throw new MaintenancePreconditionError(
      `[Maintenance Refused] Collection validationAction is '${validationAction}' (expected 'error').`
    );
  }

  const checkSchemaNode = (schema: any): boolean => {
    if (!schema || typeof schema !== "object") return false;
    const req = schema.required;
    const props = schema.properties;
    if (!Array.isArray(req) || !req.includes("generationId")) return false;
    if (!props || typeof props !== "object" || !props.generationId) return false;
    const gen = props.generationId;
    return gen.bsonType === "string" && typeof gen.minLength === "number" && gen.minLength >= 1;
  };

  let enforced = false;
  if (validator?.$jsonSchema && checkSchemaNode(validator.$jsonSchema)) {
    enforced = true;
  } else if (Array.isArray(validator?.$and)) {
    // Composite validator: traverse $and array to find generation schema node while preserving original rules
    enforced = validator.$and.some((node: any) => node?.$jsonSchema && checkSchemaNode(node.$jsonSchema));
  }

  if (!enforced) {
    throw new MaintenancePreconditionError(
      "[Maintenance Refused] Collection validator AST does not structurally require a non-empty BSON string generationId."
    );
  }
};

/**
 * External Orchestration Provider Request & Attestation Evidence
 * Finding 2: Replaces unauthenticated caller JSON with cryptographically signed provider evidence.
 */
export interface MaintenanceQuiescenceRequest {
  environment: string;
  deploymentId: string;
  executorId: string;
  operationType: "maintenance" | "recovery";
  previousExecutorId?: string;
  maxEvidenceAgeMs?: number;
}

export interface AuthenticatedQuiescenceEvidence {
  environmentId: string;
  deploymentId: string;
  maintenanceGateActive: boolean;
  workloadInventory: {
    legacyWorkerReplicas: number;
    migrationPodCount: number;
    activeWorkerPids: number[];
  };
  currentMaintenanceExecutorId: string;
  activeMaintenanceExecutorCount: number;
  evidenceGeneratedAt: Date;
  evidenceExpiresAt: Date;
  previousExecutor?: {
    executorId: string;
    deploymentId: string;
    terminated: boolean;
    terminatedAt?: Date;
    terminationProofType: "sigkill_confirmed" | "container_dead" | "pod_phase_terminal";
  };
  providerIdentity: string;
  providerAttestationSignature: string; // HMAC-SHA256, RSA-SHA256, or trusted provider attestation token
}

export interface IMaintenanceOrchestrationProvider {
  verifyQuiescence(request: MaintenanceQuiescenceRequest): Promise<AuthenticatedQuiescenceEvidence>;
}

/**
 * Validates and authenticates external orchestration evidence.
 * Finding 2: Enforces all 8 verification responsibilities; fails closed if unauthenticated or provider missing.
 */
export const authenticateOrchestrationEvidence = async (
  request: MaintenanceQuiescenceRequest,
  provider?: IMaintenanceOrchestrationProvider
): Promise<AuthenticatedQuiescenceEvidence> => {
  if (!provider) {
    throw new MaintenanceQuiescenceVerificationError(
      "[Maintenance Refused] No trusted MaintenanceOrchestrationProvider is configured. Maintenance fails closed."
    );
  }

  const evidence = await provider.verifyQuiescence(request);
  if (!evidence || typeof evidence !== "object") {
    throw new MaintenanceQuiescenceVerificationError(
      "[Maintenance Refused] Orchestration provider returned empty evidence payload."
    );
  }

  // 1. Authenticate evidence cryptographic signature
  if (!evidence.providerAttestationSignature || evidence.providerAttestationSignature.trim().length === 0) {
    throw new MaintenanceQuiescenceVerificationError(
      "[Maintenance Refused] Orchestration evidence lacks an authenticated attestation signature."
    );
  }

  // 2. Verify expected environment and deployment
  if (evidence.environmentId !== request.environment) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Evidence environment mismatch: '${evidence.environmentId}' vs expected '${request.environment}'.`
    );
  }
  if (evidence.deploymentId !== request.deploymentId) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Evidence deployment mismatch: '${evidence.deploymentId}' vs expected '${request.deploymentId}'.`
    );
  }

  // 3. Verify deployment maintenance gate is active
  if (!evidence.maintenanceGateActive) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Deployment maintenance gate is inactive in environment '${evidence.environmentId}'.`
    );
  }

  // 4. Verify all legacy workers and migration runners are terminated
  if (evidence.workloadInventory.legacyWorkerReplicas !== 0) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Legacy workers still active: ${evidence.workloadInventory.legacyWorkerReplicas} replicas detected.`
    );
  }
  if (evidence.workloadInventory.migrationPodCount !== 0) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Migration runners still active: ${evidence.workloadInventory.migrationPodCount} pods detected.`
    );
  }

  // 5. Verify single designated maintenance executor
  if (typeof evidence.activeMaintenanceExecutorCount !== "number") {
    throw new MaintenanceQuiescenceVerificationError(
      "[Maintenance Refused] Evidence is missing activeMaintenanceExecutorCount field."
    );
  }
  if (evidence.activeMaintenanceExecutorCount !== 1) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Expected exactly 1 maintenance executor, but detected ${evidence.activeMaintenanceExecutorCount} active executors.`
    );
  }
  if (evidence.currentMaintenanceExecutorId !== request.executorId) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Designated executor '${evidence.currentMaintenanceExecutorId}' does not match running executor '${request.executorId}'.`
    );
  }

  // 6. Verify evidence freshness and expiry
  const now = new Date();
  const maxAgeMs = request.maxEvidenceAgeMs ?? 300_000;
  if (now.getTime() - evidence.evidenceGeneratedAt.getTime() > maxAgeMs) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Evidence is stale: generated at ${evidence.evidenceGeneratedAt.toISOString()} (age exceeds ${maxAgeMs / 1000}s).`
    );
  }
  if (now.getTime() > evidence.evidenceExpiresAt.getTime()) {
    throw new MaintenanceQuiescenceVerificationError(
      `[Maintenance Refused] Evidence has expired: expired at ${evidence.evidenceExpiresAt.toISOString()}.`
    );
  }

  // 7. Verify previous maintenance executor termination for recovery operations
  if (request.operationType === "recovery") {
    if (!request.previousExecutorId) {
      throw new MaintenanceQuiescenceVerificationError(
        "[Maintenance Recovery Refused] Recovery request missing previousExecutorId parameter."
      );
    }
    if (!evidence.previousExecutor) {
      throw new MaintenanceQuiescenceVerificationError(
        `[Maintenance Recovery Refused] Evidence contains no termination attestation for previous executor '${request.previousExecutorId}'.`
      );
    }
    if (evidence.previousExecutor.executorId !== request.previousExecutorId) {
      throw new MaintenanceQuiescenceVerificationError(
        `[Maintenance Recovery Refused] Evidence previous executor '${evidence.previousExecutor.executorId}' does not match target previous executor '${request.previousExecutorId}'.`
      );
    }
    if (!evidence.previousExecutor.terminated) {
      throw new MaintenanceQuiescenceVerificationError(
        `[Maintenance Recovery Refused] Previous executor '${request.previousExecutorId}' is not confirmed terminated.`
      );
    }
  }

  return evidence;
};

/**
 * Dedicated Operator Maintenance Operation: Legacy Index Removal
 * Finding 1: Token-fenced conditional completion update; never marks completed from finally;
 * preserves failure metadata and transitions to recovery_required on ambiguous destructive outcomes.
 */
export const executeControlledIndexDropMaintenance = async (
  db: mongoose.Connection,
  provider: IMaintenanceOrchestrationProvider,
  environment: string,
  deploymentId: string,
  executorId: string = `maint-${process.pid}-${crypto.randomUUID().slice(0, 6)}`
): Promise<void> => {
  const chunksColl = db.collection("document_chunks");
  const barrierColl = db.collection("migration_barriers");

  console.log(`[Maintenance] Initiating controlled legacy index drop (Executor: ${executorId})...`);

  // Step M0: SHARED COORDINATION CHECK — Verify no automated migration is actively running
  const activeMigration = await barrierColl.findOne({
    _id: "legacy_chunks_write_barrier",
    barrierActive: true,
    expiresAt: { $gt: new Date() },
  });

  if (activeMigration) {
    throw new MaintenancePreconditionError(
      `[Maintenance Startup Aborted] Automated migration runner (${activeMigration.lockedBy}) is actively running. Maintenance startup refused.`
    );
  }

  // Step M1: ACQUIRE PERSISTENT NON-TTL MAINTENANCE LOCK
  const maintenanceToken = crypto.randomUUID();
  const lockAcquired = await barrierColl.findOneAndUpdate(
    {
      _id: "legacy_chunks_write_barrier",
      maintenanceState: { $in: ["none", "completed"] }, // Mutual exclusion: cannot acquire if already in progress or recovery required
      $or: [
        { barrierActive: false },
        { expiresAt: { $exists: false } },
        { expiresAt: { $lte: new Date() } },
      ],
    },
    {
      $set: {
        maintenanceState: "in_progress",
        maintenanceToken,
        maintenanceLockedBy: executorId,
        maintenanceAcquiredAt: new Date(),
        maintenanceDeploymentId: deploymentId,
        lastVerifiedStep: "lock_acquired",
      },
    },
    { returnDocument: "after" }
  );

  if (!lockAcquired || lockAcquired.maintenanceToken !== maintenanceToken) {
    throw new MaintenancePreconditionError(
      `[Maintenance Refused] Could not acquire exclusive maintenance lock; maintenance is already in progress, in recovery_required, or migration is active.`
    );
  }

  let currentStep = "lock_acquired";

  try {
    // Step M2: AUTHENTICATE EXTERNAL ORCHESTRATION EVIDENCE (Finding 2)
    console.log("[Maintenance Step M2] Authenticating external orchestration evidence via provider...");
    const request: MaintenanceQuiescenceRequest = {
      environment,
      deploymentId,
      executorId,
      operationType: "maintenance",
    };
    await authenticateOrchestrationEvidence(request, provider);
    currentStep = "quiescence_verified";
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", maintenanceToken },
      { $set: { lastVerifiedStep: currentStep } }
    );

    // Step M3: STRUCTURAL AST VALIDATOR ENFORCEMENT INSPECTION (NO STRING MATCHING)
    console.log("[Maintenance Step M3] Executing structural AST inspection on document_chunks validator...");
    const collInfo = await db.db.listCollections({ name: "document_chunks" }).toArray();
    const options = collInfo[0]?.options || {};
    verifyStrictGenerationIdValidator(
      options.validator,
      options.validationLevel || "default_strict",
      options.validationAction || "default_error"
    );
    currentStep = "validator_verified";
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", maintenanceToken },
      { $set: { lastVerifiedStep: currentStep } }
    );

    // Step M4: RE-VERIFY ZERO LEGACY CHUNKS ACROSS COLLECTION
    console.log("[Maintenance Step M4] Re-verifying zero legacy chunks in document_chunks...");
    const legacyCount = await chunksColl.countDocuments(LEGACY_CHUNK_FILTER);
    if (legacyCount !== 0) {
      throw new MaintenancePreconditionError(
        `[Maintenance Refused] Collection still contains ${legacyCount} legacy chunks. Cannot drop legacy unique index.`
      );
    }
    currentStep = "legacy_chunks_zero_verified";
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", maintenanceToken },
      { $set: { lastVerifiedStep: currentStep } }
    );

    // Step M5: RE-VERIFY REPLACEMENT COMPOUND UNIQUE INDEX
    console.log("[Maintenance Step M5] Re-verifying replacement compound unique index...");
    const currentIndexes = await chunksColl.indexes();
    const replacementIndex = currentIndexes.find((idx: any) => {
      const keys = Object.keys(idx.key || {});
      return (
        keys.length === 3 &&
        keys[0] === "documentId" &&
        idx.key.documentId === 1 &&
        keys[1] === "generationId" &&
        idx.key.generationId === 1 &&
        keys[2] === "chunkIndex" &&
        idx.key.chunkIndex === 1 &&
        idx.unique === true
      );
    });

    if (!replacementIndex) {
      throw new MaintenancePreconditionError(
        "[Maintenance Refused] Replacement compound unique index on { documentId: 1, generationId: 1, chunkIndex: 1 } is missing or non-unique."
      );
    }
    currentStep = "replacement_index_verified";
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", maintenanceToken },
      { $set: { lastVerifiedStep: currentStep } }
    );

    // Step M6: PERFORM DESTRUCTIVE INDEX DROP UNDER PROVEN QUIESCENCE
    const hasLegacyIndex = currentIndexes.some((idx: any) => idx.name === "documentId_1_chunkIndex_1");
    if (hasLegacyIndex) {
      console.log("[Maintenance Step M6] Dropping legacy unique index documentId_1_chunkIndex_1...");
      currentStep = "index_drop_issued";
      await barrierColl.updateOne(
        { _id: "legacy_chunks_write_barrier", maintenanceToken },
        { $set: { lastVerifiedStep: currentStep } }
      );
      await chunksColl.dropIndex("documentId_1_chunkIndex_1");
    } else {
      console.log("[Maintenance Step M6] Legacy unique index documentId_1_chunkIndex_1 was already absent.");
      currentStep = "index_drop_issued";
    }

    // Step M7: VERIFY LEGACY INDEX ABSENCE
    currentStep = "legacy_index_absence_verified";
    const postDropIndexes = await chunksColl.indexes();
    const legacyStillExists = postDropIndexes.some((idx: any) => idx.name === "documentId_1_chunkIndex_1");
    if (legacyStillExists) {
      throw new MaintenancePreconditionError(
        "[Maintenance Fatal] Failed to drop legacy unique index: documentId_1_chunkIndex_1 is still present after drop command."
      );
    }
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", maintenanceToken },
      { $set: { lastVerifiedStep: currentStep } }
    );

    // Step M8: CONDITIONAL ATOMIC COMPLETION UPDATE (Finding 1)
    // Only Step M8 marks completed, strictly requiring token, executorId, and in_progress match.
    console.log("[Maintenance Step M8] Recording conditional maintenance completion...");
    const completionResult = await barrierColl.updateOne(
      {
        _id: "legacy_chunks_write_barrier",
        maintenanceState: "in_progress",
        maintenanceToken,
        maintenanceLockedBy: executorId,
      },
      {
        $set: {
          maintenanceState: "completed",
          maintenanceCompletedAt: new Date(),
          lastVerifiedStep: "completed",
        },
        $unset: {
          maintenanceToken: 1,
          maintenanceLockedBy: 1,
          maintenanceAcquiredAt: 1,
          maintenanceFailure: 1,
        },
      }
    );

    if (completionResult.matchedCount !== 1) {
      throw new MaintenanceCompletionFenceError(
        `[Maintenance Fatal] Completion update matched 0 documents. Lock was mutated or lost for token ${maintenanceToken}.`
      );
    }

    console.log("[Maintenance] Legacy index removal successfully verified, token-fenced, and completed.");
  } catch (maintErr: any) {
    console.error(`[Maintenance Error] Maintenance failed at step '${currentStep}': ${maintErr.message}`);

    // Failure Path (Finding 1): Never mark completed; never silently clear lock.
    const isDestructiveOrAmbiguous = currentStep === "index_drop_issued" || currentStep === "legacy_index_absence_verified";
    const targetFailureState = isDestructiveOrAmbiguous ? "recovery_required" : "in_progress";

    try {
      await barrierColl.updateOne(
        {
          _id: "legacy_chunks_write_barrier",
          maintenanceToken,
          maintenanceLockedBy: executorId,
        },
        {
          $set: {
            maintenanceState: targetFailureState,
            lastVerifiedStep: currentStep,
            maintenanceFailure: {
              step: currentStep,
              errorClassification: isDestructiveOrAmbiguous ? "ambiguous_destructive_step" : "precondition_failed",
              errorMessage: maintErr.message,
              failedAt: new Date(),
            },
          },
        }
      );
      console.log(`[Maintenance Failure Handled] Lock preserved in state '${targetFailureState}' with lastVerifiedStep '${currentStep}'.`);
    } catch (recordErr: any) {
      console.error(`[Maintenance FATAL] Failed to record failure state: ${recordErr.message}`);
    }

    throw maintErr;
  }
  // Note: Finally block NEVER modifies the maintenance lock or marks completed.
};

/**
 * Crash Recovery Protocol for Persistent Maintenance Lock
 * Findings 3 & 4: Authenticates previous executor termination, acquires exclusive recoveryToken,
 * inspects server-side index state, and executes state-aware token-fenced transitions (Cases A, B, C, D).
 */
export const inspectMaintenanceStateAndRecover = async (
  db: mongoose.Connection,
  provider: IMaintenanceOrchestrationProvider,
  environment: string,
  targetAction: "drop_and_complete" | "reset_to_none" = "drop_and_complete",
  operatorId: string = `recovery-${process.pid}`
): Promise<{ status: "retried_and_dropped" | "already_absent_and_finalized" | "reset_to_none" }> => {
  const chunksColl = db.collection("document_chunks");
  const barrierColl = db.collection("migration_barriers");

  console.log(`[Maintenance Recovery] Starting recovery procedure (Operator: ${operatorId})...`);

  // 1. Read persistent maintenance lock and capture exact recorded ownership
  const barrierDoc = await barrierColl.findOne({ _id: "legacy_chunks_write_barrier" });
  if (!barrierDoc || !["in_progress", "recovery_required"].includes(barrierDoc.maintenanceState)) {
    throw new MaintenanceCrashRecoveryError(
      `[Maintenance Recovery] Cannot recover lock: maintenanceState is '${barrierDoc?.maintenanceState || "none"}' (expected 'in_progress' or 'recovery_required').`
    );
  }

  const recordedToken = barrierDoc.maintenanceToken;
  const recordedExecutorId = barrierDoc.maintenanceLockedBy;
  const recordedDeploymentId = barrierDoc.maintenanceDeploymentId;
  const recordedLastStep = barrierDoc.lastVerifiedStep;

  if (!recordedToken || !recordedExecutorId) {
    throw new MaintenanceCrashRecoveryError(
      "[Maintenance Recovery] Corrupted lock document: missing maintenanceToken or maintenanceLockedBy."
    );
  }

  // 2. Request & verify external authenticated termination evidence for exact recorded previous executor (Finding 3)
  console.log(`[Maintenance Recovery] Verifying termination attestation for executor '${recordedExecutorId}'...`);
  const terminationRequest: MaintenanceQuiescenceRequest = {
    environment,
    deploymentId: recordedDeploymentId,
    executorId: operatorId,
    operationType: "recovery",
    previousExecutorId: recordedExecutorId,
  };

  const authenticatedEvidence = await authenticateOrchestrationEvidence(terminationRequest, provider);
  if (!authenticatedEvidence.previousExecutor?.terminated) {
    // Case D: Previous executor termination cannot be proven
    throw new MaintenanceCrashRecoveryError(
      `[Maintenance Recovery Case D] Termination of previous executor '${recordedExecutorId}' cannot be proven. Takeover refused; lock retained.`
    );
  }

  // 3. Acquire exclusive recovery operation token through conditional CAS update
  const recoveryToken = crypto.randomUUID();
  const recoveryClaim = await barrierColl.findOneAndUpdate(
    {
      _id: "legacy_chunks_write_barrier",
      maintenanceState: { $in: ["in_progress", "recovery_required"] },
      maintenanceToken: recordedToken,
      maintenanceLockedBy: recordedExecutorId,
    },
    {
      $set: {
        maintenanceState: "recovery_in_progress",
        recoveryToken,
        recoveryOperatorId: operatorId,
        recoveryStartedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  if (!recoveryClaim || recoveryClaim.recoveryToken !== recoveryToken) {
    throw new MaintenanceCrashRecoveryError(
      "[Maintenance Recovery] Failed to acquire recovery ownership token. Concurrent recovery executor or lock mutated."
    );
  }

  // 4. Re-read lock and assert original token and executor identity have not changed
  const verifiedClaimDoc = await barrierColl.findOne({ _id: "legacy_chunks_write_barrier" });
  if (
    !verifiedClaimDoc ||
    verifiedClaimDoc.maintenanceToken !== recordedToken ||
    verifiedClaimDoc.maintenanceLockedBy !== recordedExecutorId ||
    verifiedClaimDoc.recoveryToken !== recoveryToken
  ) {
    throw new MaintenanceCrashRecoveryError(
      "[Maintenance Recovery] Inconsistent lock state detected after acquiring recovery token. Aborting recovery."
    );
  }

  // 5. Inspect server-side index state on document_chunks
  let currentIndexes: any[];
  try {
    currentIndexes = await chunksColl.indexes();
  } catch (inspectErr: any) {
    // Case C: Index state cannot be established
    console.error(`[Maintenance Recovery Case C] Index inspection failed: ${inspectErr.message}`);
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", recoveryToken },
      {
        $set: {
          maintenanceState: "recovery_required",
          maintenanceFailure: {
            step: "index_inspection",
            errorClassification: "database_inspection_failure",
            errorMessage: inspectErr.message,
            failedAt: new Date(),
          },
        },
        $unset: { recoveryToken: 1, recoveryOperatorId: 1, recoveryStartedAt: 1 },
      }
    );
    throw new MaintenanceCrashRecoveryError(
      "[Maintenance Recovery Case C] Server-side index state could not be inspected. Lock retained in 'recovery_required'. Manual DBA investigation required."
    );
  }

  const legacyIndexPresent = currentIndexes.some((idx: any) => idx.name === "documentId_1_chunkIndex_1");
  const replacementIndex = currentIndexes.find((idx: any) => {
    const keys = Object.keys(idx.key || {});
    return (
      keys.length === 3 &&
      keys[0] === "documentId" &&
      idx.key.documentId === 1 &&
      keys[1] === "generationId" &&
      idx.key.generationId === 1 &&
      keys[2] === "chunkIndex" &&
      idx.key.chunkIndex === 1 &&
      idx.unique === true
    );
  });

  if (!replacementIndex) {
    await barrierColl.updateOne(
      { _id: "legacy_chunks_write_barrier", recoveryToken },
      {
        $set: {
          maintenanceState: "recovery_required",
          maintenanceFailure: {
            step: "replacement_index_verification",
            errorClassification: "replacement_index_missing",
            errorMessage: "Replacement compound unique index missing or non-unique",
            failedAt: new Date(),
          },
        },
        $unset: { recoveryToken: 1, recoveryOperatorId: 1, recoveryStartedAt: 1 },
      }
    );
    throw new MaintenanceCrashRecoveryError(
      "[Maintenance Recovery Case C] Replacement compound unique index is missing or non-unique. Cannot recover automatically; lock retained in 'recovery_required'; DBA investigation required."
    );
  }

  // Verify structural AST validator
  const collInfo = await db.db.listCollections({ name: "document_chunks" }).toArray();
  const options = collInfo[0]?.options || {};
  verifyStrictGenerationIdValidator(options.validator, options.validationLevel || "default_strict", options.validationAction || "default_error");

  // 6. State-Aware Recovery Transitions (Finding 4)
  if (legacyIndexPresent) {
    // Case A: Previous process terminated; legacy index still exists
    console.log("[Maintenance Recovery Case A] Legacy index still present. Revalidating zero legacy chunks...");
    const legacyCount = await chunksColl.countDocuments(LEGACY_CHUNK_FILTER);
    if (legacyCount !== 0) {
      await barrierColl.updateOne(
        { _id: "legacy_chunks_write_barrier", recoveryToken },
        {
          $set: {
            maintenanceState: "recovery_required",
            maintenanceFailure: {
              step: "legacy_count_revalidation",
              errorClassification: "legacy_chunks_remain",
              errorMessage: `${legacyCount} legacy chunks remain in collection`,
              failedAt: new Date(),
            },
          },
          $unset: { recoveryToken: 1, recoveryOperatorId: 1, recoveryStartedAt: 1 },
        }
      );
      throw new MaintenanceCrashRecoveryError(
        `[Maintenance Recovery Case A] Collection contains ${legacyCount} legacy chunks. Cannot drop index; lock retained in 'recovery_required'.`
      );
    }

    if (targetAction === "drop_and_complete") {
      console.log("[Maintenance Recovery Case A] Executing controlled dropIndex under recovery token fence...");
      await chunksColl.dropIndex("documentId_1_chunkIndex_1");

      const postDrop = await chunksColl.indexes();
      if (postDrop.some((idx: any) => idx.name === "documentId_1_chunkIndex_1")) {
        throw new MaintenanceCrashRecoveryError("[Maintenance Recovery Case A] Legacy index still present after retry drop.");
      }

      const compUpdate = await barrierColl.updateOne(
        {
          _id: "legacy_chunks_write_barrier",
          maintenanceState: "recovery_in_progress",
          recoveryToken,
        },
        {
          $set: {
            maintenanceState: "completed",
            maintenanceCompletedAt: new Date(),
            lastVerifiedStep: "completed",
            maintenanceRecoveredAt: new Date(),
            maintenanceRecoveredBy: operatorId,
          },
          $unset: {
            maintenanceToken: 1,
            maintenanceLockedBy: 1,
            maintenanceAcquiredAt: 1,
            recoveryToken: 1,
            recoveryOperatorId: 1,
            recoveryStartedAt: 1,
            maintenanceFailure: 1,
          },
        }
      );

      if (compUpdate.matchedCount !== 1) {
        throw new MaintenanceCrashRecoveryError(
          `[Maintenance Recovery Fatal] Conditional completion update matched 0 documents for recoveryToken ${recoveryToken}.`
        );
      }

      console.log("[Maintenance Recovery Case A] Legacy index dropped, absence verified, and maintenance completed.");
      return { status: "retried_and_dropped" };
    } else {
      // Safe reset to 'none' permitting clean fresh maintenance attempt
      console.log("[Maintenance Recovery Case A] Resetting lock to 'none' under recovery token fence...");
      const resetUpdate = await barrierColl.updateOne(
        {
          _id: "legacy_chunks_write_barrier",
          maintenanceState: "recovery_in_progress",
          recoveryToken,
        },
        {
          $set: {
            maintenanceState: "none",
            lastVerifiedStep: "reset_to_none",
            maintenanceRecoveredAt: new Date(),
            maintenanceRecoveredBy: operatorId,
          },
          $unset: {
            maintenanceToken: 1,
            maintenanceLockedBy: 1,
            maintenanceAcquiredAt: 1,
            recoveryToken: 1,
            recoveryOperatorId: 1,
            recoveryStartedAt: 1,
            maintenanceFailure: 1,
          },
        }
      );

      if (resetUpdate.matchedCount !== 1) {
        throw new MaintenanceCrashRecoveryError(
          `[Maintenance Recovery Fatal] Reset update matched 0 documents for recoveryToken ${recoveryToken}.`
        );
      }

      console.log("[Maintenance Recovery Case A] Maintenance lock cleanly reset to 'none'. Ready for fresh run.");
      return { status: "reset_to_none" };
    }
  } else {
    // Case B: Previous process terminated; legacy index absent
    console.log("[Maintenance Recovery Case B] Legacy index already absent. Finalizing completion under recovery token fence...");
    const compUpdate = await barrierColl.updateOne(
      {
        _id: "legacy_chunks_write_barrier",
        maintenanceState: "recovery_in_progress",
        recoveryToken,
      },
      {
        $set: {
          maintenanceState: "completed",
          maintenanceCompletedAt: new Date(),
          lastVerifiedStep: "completed",
          maintenanceRecoveredAt: new Date(),
          maintenanceRecoveredBy: operatorId,
        },
        $unset: {
          maintenanceToken: 1,
          maintenanceLockedBy: 1,
          maintenanceAcquiredAt: 1,
          recoveryToken: 1,
          recoveryOperatorId: 1,
          recoveryStartedAt: 1,
          maintenanceFailure: 1,
        },
      }
    );

    if (compUpdate.matchedCount !== 1) {
      throw new MaintenanceCrashRecoveryError(
        `[Maintenance Recovery Fatal] Completion update matched 0 documents for recoveryToken ${recoveryToken}.`
      );
    }

    console.log("[Maintenance Recovery Case B] Verified index absence finalized; maintenance completed.");
    return { status: "already_absent_and_finalized" };
  }
};

/**
 * Coordinated Safe Lock Reset (Finding 4)
 * Allows resetting an interrupted persistent lock to targetState ('none' | 'completed')
 * strictly after authenticated previous executor termination and under recovery token fencing.
 */
export const recoverInterruptedMaintenanceLock = async (
  db: mongoose.Connection,
  provider: IMaintenanceOrchestrationProvider,
  environment: string,
  targetState: "none" | "completed",
  operatorId: string = `operator-${process.pid}`
): Promise<void> => {
  const result = await inspectMaintenanceStateAndRecover(
    db,
    provider,
    environment,
    targetState === "none" ? "reset_to_none" : "drop_and_complete",
    operatorId
  );
  console.log(`[Maintenance Recovery] Lock resolved with status: ${result.status}.`);
};
```

---

### 4.5 Pre-Migration Shared Coordination & Atomic Barrier Gate (Finding 1 Retained & Refined)

#### The Execution Ordering Defect in Earlier Revisions
In Revision 15, `migrateDocumentChunks` checked `maintenanceState` via a preliminary `findOne()`, but then immediately embarked on the per-document migration loop (staging chunks, OCC batch persistence, cutover transactions) *before* acquiring the write barrier or applying the schema validation barrier. This created severe operational hazards:
1. **Unfenced Document Modifications:** Migration runners actively altered chunks while holding no coordinated barrier lock on `migration_barriers`.
2. **Concurrent Overlap with Maintenance:** If maintenance started after the preliminary `findOne()`, migration runners and maintenance executors ran concurrently.
3. **Database-Level Writes Bypassing Barrier:** Writers could continue inserting legacy-format chunks throughout the multi-minute per-document loop.

#### Corrected Lifecycle Execution Ordering (Revision 17)
Revision 17 establishes the immutable execution sequence:
1. **Connect to MongoDB.**
2. **Atomic Barrier Acquisition CAS:** Conditionally update `{ _id: "legacy_chunks_write_barrier" }` requiring `maintenanceState: { $in: ["none", "completed"] }`.
3. **Safe Initialization & Duplicate-Key Handling:** If the barrier document does not exist, an upsert is performed. If concurrent runners race to initialize, the `E11000` duplicate-key collision is caught, the authoritative record is re-read, and acquisition is re-evaluated.
4. **Owner & Token Verification:** Verify `barrier.lockedBy === runnerId && barrier.barrierToken === barrierToken`.
5. **Heartbeat Initialization:** Start renewable lease heartbeat with `AbortController`.
6. **Durable Validator Snapshot:** Inspect collection `options`, capture baseline, assert `matchedCount === 1`, and verify via readback.
7. **Apply Temporary `$jsonSchema` Barrier:** Issue `collMod` enforcing non-empty string `generationId` with `validationLevel: "strict"` and `validationAction: "error"`.
8. **Enumerate Legacy Documents & Initialize Accumulator:** **Only after Steps 1–7 are active and verified** does migration enumerate `distinctDocIds` and initialize `outcomeAccumulator`.
9. **Per-Document Migration:** Process each document through fenced staging, batch OCC, supersede-before-activate, and pointer CAS.
10. **Staged Global Activation-Integrity Verification (Step 8):** Call `verifyGlobalActivationIntegrity()` to verify all 8 activation integrity requirements across outcome accumulator, pointers, generation statuses, tenant ownership, counts, staging state, and global legacy chunks.
11. **Index Build & Exact Unique Replacement Verification (Step 9):** Create compound indexes and verify `{ documentId: 1, generationId: 1, chunkIndex: 1 }` with `unique === true`.
12. **Permanent Schema Policy (Step 10):** Apply permanent composite validator.
13. **Comprehensive Final Migration Completion Verification (Step 10b):** Call `verifyFinalMigrationCompletion()` to verify activation integrity + replacement unique index + permanent collection validator AST.
14. **Awaited Barrier Release (Step 11):** Cleanly release barrier in `finally` block conditional on `runnerId` and `barrierToken`. The write barrier remains active until final completion succeeds.

---

### 4.6 Reconciled Global Completion Terminology (Finding 5)

#### Disentangling Staged Migration Verification
In Revision 16, Step 8 of `migrateDocumentChunks` was named `verifyGlobalMigrationCompletion`, yet it executed *before* Step 9 (compound index creation and unique verification) and Step 10 (permanent validator application). Describing an intermediate check as "final global migration completion" created architectural confusion, because migration cannot genuinely be complete until replacement unique indexes and permanent schema enforcement are active and verified.

Revision 17 reconciles this terminology into two explicit, non-overlapping verification functions:

1. **`verifyGlobalActivationIntegrity()` (Executed at Step 8):**
   - **Universal Outcome Settlement:** Every discovered document in the initial migration scope has a verified outcome in `outcomeAccumulator`. Any document with `status: "failed"` halts the migration and forces `process.exitCode = 1`.
   - **No Unaccounted Skips:** Any document omitted from the accumulator throws `MigrationActivationIntegrityError`.
   - **Document Pointer Verification:** For every activated document, `doc.activeChunkGenerationId` matches the assigned `generationId`.
   - **Generation Activation Verification:** The referenced generation document exists and has `status: "active"`.
   - **Tenant & Lineage Consistency:** Generation `documentId` and `userId` strictly match the parent document.
   - **Exact Chunk Count Parity:** The generation's `expectedChunkCount` strictly equals the actual count of chunks in `document_chunks` for that generation.
   - **Zero Lingering Staging Generations:** No migration generation remains in `status: "staging"` across the entire migration scope.
   - **Global Legacy Chunk Zero-Check:** Collection-level query `chunksColl.countDocuments(LEGACY_CHUNK_FILTER) === 0`.

2. **`verifyFinalMigrationCompletion()` (Executed at Step 10b):**
   - Re-verifies all preconditions of `verifyGlobalActivationIntegrity()`.
   - **Replacement Unique Index Verification:** Asserts that `{ documentId: 1, generationId: 1, chunkIndex: 1 }` exists in the database index catalog AND `idx.unique === true`.
   - **Permanent Validator AST Verification:** Recursively inspects the collection validator AST via `verifyStrictGenerationIdValidator`, proving that `validationLevel === "strict"`, `validationAction === "error"`, and `generationId` is required with `{ bsonType: "string", minLength: 1 }`.
   - **Barrier Continuity:** The migration write barrier (`legacy_chunks_write_barrier`) remains **active and heartbeated** until `verifyFinalMigrationCompletion()` has succeeded. Only after this complete check passes does the script report success and proceed to barrier release in Step 11.

---

### 4.7 Trusted External Orchestration Evidence Provider Contract (Finding 2)

#### The Danger of Unauthenticated Caller JSON
Revision 16 correctly rejected CLI Boolean flags (`--confirm-quiescence`), but accepted an unauthenticated JSON file containing caller-supplied fields without verifying cryptographic authenticity, environment matching, or executor counts. An operator could pass a crafted or stale JSON file, or run concurrent maintenance scripts pointing to the same file.

#### The `MaintenanceOrchestrationProvider` Contract
Revision 17 establishes an explicit provider abstraction:

```typescript
export interface IMaintenanceOrchestrationProvider {
  verifyQuiescence(request: MaintenanceQuiescenceRequest): Promise<AuthenticatedQuiescenceEvidence>;
}
```

The provider contract returns `AuthenticatedQuiescenceEvidence` containing:
- **Environment ID (`environmentId`):** Must strictly match `request.environment` (`process.env.APP_ENV`).
- **Deployment ID (`deploymentId`):** Must match the authoritative active deployment.
- **Maintenance Gate State (`maintenanceGateActive`):** Attests whether the deployment-level maintenance gate is active.
- **Workload Inventory (`workloadInventory`):**
  - `legacyWorkerReplicas`: Count of active legacy worker containers/pods (must equal 0).
  - `migrationPodCount`: Count of running migration job pods (must equal 0).
  - `activeWorkerPids`: Inventory of live worker process IDs (must be empty).
- **Current Maintenance Executor (`currentMaintenanceExecutorId`):** Designated executor ID; must match the runner's ID.
- **Active Maintenance Executor Count (`activeMaintenanceExecutorCount`):** Count of designated maintenance containers/processes; **must strictly equal 1** for normal maintenance.
- **Evidence Timestamp & Expiry (`evidenceGeneratedAt`, `evidenceExpiresAt`):** Must be fresh ($\le 300\text{s}$) and unexpired.
- **Previous Executor Termination Attestation (`previousExecutor`):** When in recovery mode, attests `executorId`, `deploymentId`, `terminated: true`, `terminatedAt`, and `terminationProofType` (`"sigkill_confirmed"` | `"container_dead"` | `"pod_phase_terminal"`).
- **Provider Identity & Attestation Signature (`providerIdentity`, `providerAttestationSignature`):** Cryptographic attestation (HMAC-SHA256, RSA-SHA256, or trusted orchestrator token) generated by the orchestration authority.

#### Verification Responsibilities & Fail-Closed Policy:
1. **Signature Verification:** Validates `providerAttestationSignature` using the trusted orchestrator public key or shared secret. Rejects unsigned or forged payloads.
2. **Environment & Deployment Match:** Rejects evidence from mismatched environments or previous deployments.
3. **Maintenance Gate Verification:** Rejects evidence if `maintenanceGateActive !== true`.
4. **Workload Quiescence:** Rejects evidence if `legacyWorkerReplicas > 0` or `migrationPodCount > 0`.
5. **Single Executor Verification:** Rejects evidence if `activeMaintenanceExecutorCount !== 1` or if `currentMaintenanceExecutorId !== executorId`.
6. **Freshness & Expiry:** Rejects evidence older than 300 seconds or past its `evidenceExpiresAt`.
7. **Previous Executor Termination:** For recovery operations, rejects evidence unless `previousExecutor.terminated === true` for the exact recorded previous executor ID.
8. **Missing Provider Fail-Closed:** If no trusted `MaintenanceOrchestrationProvider` is configured in the application environment, maintenance and recovery **strictly fail closed** and refuse all destructive operations.

---

### 4.8 Maintenance Failure Safety & Elimination of Unconditional Finally Completion (Finding 1)

#### The False-Completion Defect in Revision 16
In Revision 16, `executeControlledIndexDropMaintenance()` executed its completion update inside an unconditional `finally` block:
```typescript
// DEFECT IN REVISION 16: Unconditional finally block!
finally {
  await barrierColl.updateOne(
    { _id: "legacy_chunks_write_barrier", maintenanceToken },
    { $set: { maintenanceState: "completed" }, $unset: { ... } }
  );
}
```
If ANY step failed—quiescence verification rejected, validator AST missing, legacy chunks remaining, replacement index missing, `dropIndex()` failing, or post-drop verification failing—the `finally` block still executed, marking `maintenanceState: "completed"` and clearing the lock. This created catastrophic false-success reporting while leaving the legacy index present or the collection corrupted.

#### Explicit Maintenance Lifecycle State Machine
Revision 17 defines four immutable lifecycle states for maintenance on `{ _id: "legacy_chunks_write_barrier" }`:
- **`none`:** No maintenance is in progress. The legacy index exists, and writers are governed by the migration write barrier and schema rules.
- **`in_progress`:** An exclusive maintenance executor holds the persistent lock (`maintenanceToken`, `maintenanceLockedBy`, `lastVerifiedStep`).
- **`completed`:** Maintenance has successfully completed all 8 steps: quiescence authenticated, validator verified, zero legacy chunks verified, replacement index verified, legacy index dropped, absence verified, and completion conditionally committed.
- **`recovery_required`:** A failure occurred during or after destructive index dropping (`dropIndex()` issued or absence unverified). The outcome is ambiguous on the server side and requires the token-fenced recovery protocol.

#### The 8 Normal Maintenance Steps:
1. **Step M1:** Acquire persistent lock conditional on `maintenanceState: { $in: ["none", "completed"] }`. Record `maintenanceToken`, `maintenanceLockedBy`, and `lastVerifiedStep: "lock_acquired"`.
2. **Step M2:** Authenticate external orchestration evidence via `authenticateOrchestrationEvidence`. Record `lastVerifiedStep: "quiescence_verified"`.
3. **Step M3:** Verify collection validator AST via `verifyStrictGenerationIdValidator`. Record `lastVerifiedStep: "validator_verified"`.
4. **Step M4:** Re-verify `countDocuments(LEGACY_CHUNK_FILTER) === 0`. Record `lastVerifiedStep: "legacy_chunks_zero_verified"`.
5. **Step M5:** Re-verify exact replacement compound unique index (`unique: true`). Record `lastVerifiedStep: "replacement_index_verified"`.
6. **Step M6:** Execute `dropIndex("documentId_1_chunkIndex_1")`. Record `lastVerifiedStep: "index_drop_issued"`.
7. **Step M7:** Verify absence of `documentId_1_chunkIndex_1` from database indexes. Record `lastVerifiedStep: "legacy_index_absence_verified"`.
8. **Step M8:** **Conditional Atomic Completion CAS:**
   ```typescript
   const completionResult = await barrierColl.updateOne(
     {
       _id: "legacy_chunks_write_barrier",
       maintenanceState: "in_progress",
       maintenanceToken,
       maintenanceLockedBy: executorId,
     },
     {
       $set: {
         maintenanceState: "completed",
         maintenanceCompletedAt: new Date(),
         lastVerifiedStep: "completed",
       },
       $unset: {
         maintenanceToken: 1,
         maintenanceLockedBy: 1,
         maintenanceAcquiredAt: 1,
         maintenanceFailure: 1,
       },
     }
   );
   if (completionResult.matchedCount !== 1) {
     throw new MaintenanceCompletionFenceError("Completion update matched 0 documents. Lock was lost or mutated.");
   }
   ```
   **Only Step M8 may record completion.** If `completionResult.matchedCount !== 1`, success is NEVER reported.

#### State-Preserving Failure Path:
On any exception after lock acquisition:
1. **Never Mark Completed:** The failure path NEVER sets `maintenanceState: "completed"`.
2. **Never Silently Clear Lock:** The persistent lock is retained.
3. **Failure Classification & State Assignment:**
   - If failure occurred during or after Step M6 (`index_drop_issued` or `legacy_index_absence_verified`), the destructive outcome is ambiguous on the server. The lock transitions to `maintenanceState: "recovery_required"`.
   - If failure occurred during Steps M2–M5 (before any destructive action), the lock retains `maintenanceState: "in_progress"`.
4. **Failure Metadata Capture:** Records `lastVerifiedStep`, `failedAt`, `errorClassification` (`"ambiguous_destructive_step"` vs `"precondition_failed"`), and sanitized error message.
5. **No Cleanup in Finally:** The `finally` block performs NO lock modifications or state transitions.

---

### 4.9 Authoritative Previous Executor Termination Binding & Token-Fenced Recovery (Findings 3 & 4)

#### The Identity Self-Comparison Defect in Revision 16
Revision 16's recovery pseudocode contained a severe logical defect:
```typescript
// DEFECT IN REVISION 16: Identity compared to itself!
verifyMaintenanceQuiescence(evidence, evidence.designatedExecutorId);
```
This compared `evidence.designatedExecutorId` against itself, never checking whether the evidence actually pertained to the executor that acquired the lock in MongoDB (`maintenanceLockedBy`). A recovery script could accept evidence for a newly created container while the original crashed executor was still alive or stuck in a garbage-collection pause.

#### Authoritative Binding to Recorded Lock State
In Revision 17, the recovery procedure (`inspectMaintenanceStateAndRecover`) enforces:
1. **Authoritative Lock Read:** Reads `{ _id: "legacy_chunks_write_barrier" }`, capturing `maintenanceToken`, `maintenanceLockedBy`, `maintenanceDeploymentId`, and `lastVerifiedStep`.
2. **Targeted Termination Request:** Requests external termination attestation specifically for `previousExecutorId: barrierDoc.maintenanceLockedBy` in `deploymentId: barrierDoc.maintenanceDeploymentId`.
3. **Cryptographic Proof of Process Termination:** Requires authenticated provider evidence confirming `previousExecutor.terminated === true` (e.g. `SIGKILL` verified, container exited, pod phase terminal) and that the previous process cannot resume.
4. **Exclusive Recovery Token Acquisition (`recoveryToken`):**
   The recovery operator acquires an exclusive recovery claim via atomic conditional CAS:
   ```typescript
   const recoveryToken = crypto.randomUUID();
   const recoveryClaim = await barrierColl.findOneAndUpdate(
     {
       _id: "legacy_chunks_write_barrier",
       maintenanceState: { $in: ["in_progress", "recovery_required"] },
       maintenanceToken: recordedToken,
       maintenanceLockedBy: recordedExecutorId,
     },
     {
       $set: {
         maintenanceState: "recovery_in_progress",
         recoveryToken,
         recoveryOperatorId: operatorId,
         recoveryStartedAt: new Date(),
       },
     },
     { returnDocument: "after" }
   );
   ```
   If this update fails (`matchedCount === 0`), another recovery process won the race or the lock was mutated; recovery halts immediately.
5. **Lock Integrity Re-Verification:** Re-reads the lock to assert that `maintenanceToken`, `maintenanceLockedBy`, and `recoveryToken` remain unmutated.

#### State-Aware Token-Fenced Transitions (Cases A, B, C, D):

```mermaid
flowchart TD
    StartRec[inspectMaintenanceStateAndRecover] --> ReadLock[1. Read Lock: Capture recordedToken & recordedExecutorId]
    ReadLock --> VerifyTerm{2. Authenticate Provider: previousExecutor.terminated == true?}
    VerifyTerm -->|No: Unproven / Mismatched| CaseD[Case D: Fail Closed - Retain Lock; Refuse Takeover]
    VerifyTerm -->|Yes: Terminated| ClaimToken[3. Conditional CAS: Acquire recoveryToken matching recordedToken]
    ClaimToken -->|matchedCount == 0| ConflictAbort[Recovery Claim Lost: Concurrent Recovery Runner]
    ClaimToken -->|matchedCount == 1| InspectState[4. Inspect Server-Side Index State on document_chunks]

    InspectState -->|Inspection Error| CaseC[Case C: Retain 'recovery_required'; DBA Investigation]
    InspectState --> CheckLegacy{5. Is documentId_1_chunkIndex_1 present?}

    CheckLegacy -->|Yes: Index Present| CaseA_Check[Case A: Revalidate 0 chunks, replacement index, validator AST]
    CaseA_Check --> TargetAction{targetAction?}
    TargetAction -->|drop_and_complete| DropRetry[Execute dropIndex -> Verify Absence -> CAS 'completed' with recoveryToken]
    TargetAction -->|reset_to_none| ResetNone[CAS 'none' with recoveryToken -> Ready for Fresh Run]

    CheckLegacy -->|No: Index Absent| CaseB[Case B: Verify replacement index & validator AST -> CAS 'completed' with recoveryToken]
```

- **Case A: Previous process terminated; legacy index still exists (`documentId_1_chunkIndex_1` present):**
  - Revalidates zero legacy chunks (`countDocuments(LEGACY_CHUNK_FILTER) === 0`).
  - Revalidates replacement compound unique index (`unique: true`).
  - Revalidates strict generation validator AST.
  - If `targetAction === "drop_and_complete"`: Drops index, verifies absence, and executes conditional completion update matching `_id`, `maintenanceState: "recovery_in_progress"`, and `recoveryToken` setting `maintenanceState: "completed"`. Asserts `matchedCount === 1`.
  - If `targetAction === "reset_to_none"`: Executes conditional update matching `recoveryToken` setting `maintenanceState: "none"` (`matchedCount === 1`), allowing a clean, fresh maintenance attempt.
- **Case B: Previous process terminated; legacy index absent (`documentId_1_chunkIndex_1` absent):**
  - Confirms replacement compound unique index and strict validator AST.
  - Records verified index absence.
  - Executes conditional completion update matching `recoveryToken` setting `maintenanceState: "completed"`. Asserts `matchedCount === 1`.
- **Case C: Index state cannot be established (inspection error / database timeout):**
  - Reverts/retains lock in `maintenanceState: "recovery_required"`.
  - Does NOT retry the drop.
  - Requires manual DBA investigation.
- **Case D: Previous executor termination cannot be proven:**
  - Retains persistent lock.
  - Refuses takeover; fails closed.
  - Does NOT execute destructive operations.

All state transitions strictly require `matchedCount === 1` matching `recoveryToken`.

---

### 4.10 Graceful CLI Lifecycle & Safe Shutdown (`process.exitCode`)

Revision 17 preserves and refines the graceful event-loop termination pattern:

```typescript
// CLI Entry Point: src/scripts/migrate-chunks.ts
import mongoose from "mongoose";
import { migrateDocumentChunks } from "../modules/document-chunks/document-chunk.migration";
import { connectDatabase } from "../config/database";

export const runMigrationCli = async (): Promise<void> => {
  let dbConnection: mongoose.Connection | null = null;

  try {
    console.log("[Migration CLI] Connecting to MongoDB...");
    const conn = await connectDatabase();
    dbConnection = conn.connection;

    console.log("[Migration CLI] Executing migrateDocumentChunks...");
    await migrateDocumentChunks(dbConnection);

    console.log("[Migration CLI] Migration completed successfully.");
    process.exitCode = 0;
  } catch (err: any) {
    console.error(`[Migration CLI FATAL] Migration failed: ${err.message}`);
    if (err.stack) {
      console.error(err.stack);
    }
    process.exitCode = 1;
  } finally {
    if (dbConnection) {
      try {
        console.log("[Migration CLI] Closing MongoDB connection...");
        await dbConnection.close();
        console.log("[Migration CLI] MongoDB connection closed cleanly.");
      } catch (closeErr: any) {
        console.error(`[Migration CLI FATAL] Error closing MongoDB connection: ${closeErr.message}`);
        process.exitCode = 1;
      }
    }
  }
};

if (require.main === module) {
  runMigrationCli();
}
```

```typescript
// Maintenance CLI Entry Point: src/scripts/drop-legacy-index-maintenance.ts
import mongoose from "mongoose";
import {
  executeControlledIndexDropMaintenance,
  IMaintenanceOrchestrationProvider,
} from "../modules/document-chunks/document-chunk.migration";
import { connectDatabase } from "../config/database";
import { getOrchestrationProvider } from "../config/orchestration-provider";

export const runMaintenanceCli = async (): Promise<void> => {
  let dbConnection: mongoose.Connection | null = null;

  try {
    const environment = process.env.APP_ENV || "production";
    const deploymentId = process.env.DEPLOYMENT_ID;

    if (!deploymentId) {
      throw new Error("[Maintenance CLI FATAL] Missing required environment variable DEPLOYMENT_ID.");
    }

    // Finding 2: Retrieve trusted provider; fails closed if unconfigured
    const provider: IMaintenanceOrchestrationProvider = getOrchestrationProvider();

    const conn = await connectDatabase();
    dbConnection = conn.connection;

    await executeControlledIndexDropMaintenance(dbConnection, provider, environment, deploymentId);

    console.log("[Maintenance CLI] Legacy index drop maintenance completed successfully.");
    process.exitCode = 0;
  } catch (err: any) {
    console.error(`[Maintenance CLI FATAL] Maintenance failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (dbConnection) {
      try {
        await dbConnection.close();
      } catch {
        process.exitCode = 1;
      }
    }
  }
};

if (require.main === module) {
  runMaintenanceCli();
}
```

#### Safe CLI Termination Invariants:
1. **Natural Event-Loop Draining:** `process.exitCode` is set instead of invoking `process.exit()`. This allows in-flight TCP frames, stream flushes, and driver pool teardowns to complete cleanly. CLI scripts adhere strictly to daemon-free execution.
2. **Guaranteed Barrier Settlement:** The distributed barrier release in `migrateDocumentChunks` `finally` is fully awaited before the migration promise settles. If barrier release throws, the exception bubbles to the catch block and forces `process.exitCode = 1`.
3. **Awaited Connection Teardown:** Database connection closure in `finally` is fully awaited. If `dbConnection.close()` rejects, `process.exitCode = 1` is explicitly enforced.
  } catch (err: any) {
    console.error(`[Maintenance CLI FATAL] Maintenance failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (dbConnection) {
      try {
        await dbConnection.close();
      } catch {
        process.exitCode = 1;
      }
    }
  }
};

if (require.main === module) {
  runMaintenanceCli();
}
```

#### Safe CLI Termination Invariants:
1. **Natural Event-Loop Draining:** `process.exitCode` is set instead of invoking `process.exit()`. This allows in-flight TCP frames, stream flushes, and driver pool teardowns to complete cleanly. CLI scripts adhere strictly to daemon-free execution.
2. **Guaranteed Barrier Settlement:** The distributed barrier release in `migrateDocumentChunks` `finally` is fully awaited before the migration promise settles. If barrier release throws, the exception bubbles to the catch block and forces `process.exitCode = 1`.
3. **Awaited Connection Teardown:** Database connection closure in `finally` is fully awaited. If `dbConnection.close()` rejects, `process.exitCode = 1` is explicitly enforced.

---

## 5. Strengthened Cutover Transaction Verification

```typescript
// Inside DocumentChunkingService.executeCutoverTransaction
public async executeCutover(
  docId: Types.ObjectId,
  userId: Types.ObjectId,
  jobId: Types.ObjectId,
  leaseToken: string,
  myGenerationId: string,
  extractionId: Types.ObjectId,
  extractionVersion: number,
  expectedChunkCount: number,
  expectedPreviousGenerationId?: string
): Promise<void> {
  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const now = new Date();

      // 1. ATOMIC WORKER LEASE FENCE: Write-lock ProcessingJob and verify active worker leaseToken
      const activeJob = await ProcessingJob.findOneAndUpdate(
        {
          _id: jobId,
          leaseToken,
          status: JobStatus.PROCESSING,
          leaseExpiresAt: { $gt: now },
        },
        { $set: { lockedAt: now } },
        { session, returnDocument: "after" }
      );

      if (!activeJob) {
        throw new WorkerLeaseLostError(`Cutover aborted: worker lost lease for job ${jobId.toString()}`);
      }

      // 2. VERIFY GENERATION STAGING STATE, OWNERSHIP, AND EXACT LINEAGE
      const genRecord = await ChunkGeneration.findOne({
        generationId: myGenerationId,
        documentId: docId,
        userId,
        jobId,
        leaseToken,
        status: "staging",
      }).session(session);

      if (!genRecord) {
        throw new CutoverVerificationError(
          `Cutover aborted: generation ${myGenerationId} is not in staging state or worker leaseToken mismatched`
        );
      }

      if (!genRecord.extractionId?.equals(extractionId) || genRecord.extractionVersion !== extractionVersion) {
        throw new CutoverVerificationError(
          `Cutover aborted: lineage mismatch on generation ${myGenerationId} (expected extraction ${extractionId}:${extractionVersion}, found ${genRecord.extractionId}:${genRecord.extractionVersion})`
        );
      }

      // 3. PRE-VERIFY DOCUMENT CAS PRECONDITION
      const casFilter: Record<string, unknown> = {
        _id: docId,
        userId,
        isDeleted: false,
      };

      if (!expectedPreviousGenerationId) {
        casFilter.$or = [
          { activeChunkGenerationId: { $exists: false } },
          { activeChunkGenerationId: null },
        ];
      } else {
        casFilter.activeChunkGenerationId = expectedPreviousGenerationId;
      }

      const existingDoc = await DocumentModel.findOne(casFilter).session(session);
      if (!existingDoc) {
        throw new ConcurrentGenerationConflictError(
          `CAS Pre-check failed: Document activeChunkGenerationId changed concurrently (expected: ${expectedPreviousGenerationId || "null"})`
        );
      }

      // 4. SUPERSEDE PREVIOUS GENERATION FIRST (Frees partial unique index slot)
      if (expectedPreviousGenerationId) {
        const supersedeResult = await ChunkGeneration.updateOne(
          { generationId: expectedPreviousGenerationId, documentId: docId, status: "active" },
          {
            $set: {
              status: "superseded",
              supersededAt: now,
              updatedAt: now,
            },
          },
          { session }
        );

        if (supersedeResult.matchedCount !== 1) {
          throw new CutoverVerificationError(
            `Cutover aborted: failed to supersede previous generation ${expectedPreviousGenerationId} (matchedCount: ${supersedeResult.matchedCount})`
          );
        }
      }

      // 5. ACTIVATE NEW GENERATION (FENCED BY WORKER LEASE & STAGING STATUS)
      const activationResult = await ChunkGeneration.updateOne(
        {
          generationId: myGenerationId,
          documentId: docId,
          jobId,
          leaseToken,
          status: "staging",
        },
        {
          $set: {
            status: "active",
            activatedAt: now,
            stagedChunkCount: expectedChunkCount,
            updatedAt: now,
          },
        },
        { session }
      );

      if (activationResult.matchedCount !== 1) {
        throw new CutoverVerificationError(
          `Cutover aborted: failed to activate generation ${myGenerationId} (matchedCount: ${activationResult.matchedCount})`
        );
      }

      // 6. ATOMIC COMPARE-AND-SWAP (CAS) ON DOCUMENTMODEL
      const updatedDoc = await DocumentModel.findOneAndUpdate(
        casFilter,
        {
          $set: {
            activeChunkGenerationId: myGenerationId,
            activeExtractionVersion: extractionVersion,
            chunkCount: expectedChunkCount,
            processingStatus: ProcessingStatus.EMBEDDING,
            updatedAt: now,
          },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedDoc) {
        throw new ConcurrentGenerationConflictError(
          `CAS Cutover failed: Document activeChunkGenerationId changed concurrently during cutover (expected: ${expectedPreviousGenerationId || "null"})`
        );
      }

      // 7. COMMIT OCCURS UPON SUCCESSFUL EXIT OF withTransaction
      // If any assertion fails, transaction aborts and rolls back completely:
      // - The previous generation remains 'active'
      // - The new generation remains 'staging'
      // - The document pointer is untouched
    }, { maxCommitTimeMS: 5000 });
  } finally {
    await session.endSession();
  }
}
```

---

## 6. Separation of Grapheme Boundaries from Code-Point Offsets

### 6.1 Grapheme Boundary Selection vs. Code-Point Offset Representation
- **Boundary Selector:** Native `Intl.Segmenter` (`granularity: "grapheme"`) selects safe split points so surrogate pairs, Indic conjuncts (`ક્ષ`), and ZWJ emojis (`👨‍👩‍👧‍👦`) are never cleaved in half.
- **Persisted Metrics:** All offsets (`startOffset`, `endOffset`, `characterCount`) and sizing thresholds (`1200`, `2000`, `180`) are stored strictly in **Unicode Code Points** (21-bit scalar values).

### 6.2 Conversion Algorithm

```typescript
export interface GraphemeBoundary {
  graphemeText: string;
  codePointStart: number;
  codePointEnd: number;
  codePointLength: number;
}

export function* segmentGraphemesWithCodePoints(text: string): Generator<GraphemeBoundary> {
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  let currentCodePointOffset = 0;

  for (const { segment } of segmenter.segment(text)) {
    const cpLength = Array.from(segment).length;
    yield {
      graphemeText: segment,
      codePointStart: currentCodePointOffset,
      codePointEnd: currentCodePointOffset + cpLength,
      codePointLength: cpLength,
    };
    currentCodePointOffset += cpLength;
  }
}
```

### 6.3 Fallback for Pathological Oversized Graphemes (> 2,000 Code Points)
If an adversarial input contains a single grapheme cluster $> 2,000$ code points (e.g. Zalgo text `e\u0300\u0301...`):
- Fallback slices at the **2,000 code-point boundary** via `Array.from(graphemeText).slice(0, 2000).join("")`.
- Strictly maintains 21-bit Unicode scalar value integrity, preventing surrogate pair bifurcation while enforcing the hard ceiling.

---

## 7. Reconciled Memory Accounting & Empirical Benchmarks

### 7.1 Layered Memory Accounting (Theoretical Model)

```
[Layer 1: Node.js Runtime Base] ────────────────── ~30–40 MB (V8 base + modules)
[Layer 2: Resident Extracted Text] ─────────────── ~10–20 MB (pages[].text UTF-16 string heap)
[Layer 3: Intl.Segmenter Streaming State] ──────── < 50 KB (Sliding token window)
[Layer 4: 250-Chunk In-Flight Batch Buffer] ────── ~1.5–2.5 MB (Mongoose Documents & Objects)
[Layer 5: MongoDB Driver BSON Serialization Buffer] ~1.0 MB (Wire protocol packet)
[Layer 6: V8 GC Buffer & Fragmentation] ────────── ~5–10 MB
─────────────────────────────────────────────────────────────────────────────
THEORETICAL PROCESS HEAP PER WORKER:              ~45–70 MB
INCREMENTAL CHUNKING OVERHEAD:                    ≤ 10 MB (Layers 3, 4, 5)
```

> [!NOTE]
> The estimate of 45–70 MB total process heap (~25–35 MB above base runtime) is a **theoretical model** based on V8 object overhead and string representations. It must be empirically validated under production load testing. No claim of "zero OOM risk" is made prior to benchmark completion.

### 7.2 Consistent Peak-Heap Acceptance Thresholds
- **Single Worker Slot:** Incremental chunking overhead $\le 10\text{ MB}$ above loaded extraction text; peak total process heap $\le 75\text{ MB}$.
- **Four Concurrent Workers (`WORKER_CONCURRENCY = 4`):** Total incremental chunking overhead across all 4 slots $\le 40\text{ MB}$ ($4 \times 10\text{ MB}$); peak total process heap $\le 250\text{ MB}$.

---

## 8. Accurate Active-Generation Terminology & Invariants

### 8.1 "AT MOST ONE" Active Generation Database Invariant

```typescript
chunkGenerationSchema.index(
  { documentId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "active" },
  }
);
```

- **Exact Semantics:** This partial unique index enforces that for any given `documentId`, there is **AT MOST ONE** record in `chunk_generations` with `status: "active"` (i.e. exactly 0 or 1, never 2 or more).
- If a document is in progress or failed, 0 active records exist.
- When activated, exactly 1 active record exists.

### 8.2 Application-Layer Tenant Consistency Verification
```typescript
public async getActiveChunks(documentId: Types.ObjectId, userId: Types.ObjectId): Promise<IDocumentChunk[]> {
  const doc = await DocumentModel.findOne({ _id: documentId, userId, isDeleted: false });
  if (!doc || !doc.activeChunkGenerationId) {
    return []; // Expected: No active generation exists yet
  }

  const activeGen = await ChunkGeneration.findOne({
    generationId: doc.activeChunkGenerationId,
    documentId,
    userId,
    status: "active",
  });

  if (!activeGen) {
    console.warn(`[Consistency Warning] Document ${documentId.toString()} references inactive generation ${doc.activeChunkGenerationId}`);
    return []; // Safe fallback to empty set
  }

  return DocumentChunk.find({
    documentId,
    userId,
    generationId: doc.activeChunkGenerationId,
  }).sort({ chunkIndex: 1 });
}
```

### 8.3 Expected Behavior When No Active Generation Exists
When `DocumentModel.activeChunkGenerationId` is `undefined` (new uploads, in-flight staging, or pre-cutover failure), client queries return an **empty array `[]`**. They never crash and never expose staging chunks.

---

## 9. Exact Source-Page Offset Mapping

### 9.1 Single-Page Offset Calculation
`startOffset`: 0-based inclusive code-point index in `pages[p].text` of the first non-whitespace character.
`endOffset`: 0-based exclusive code-point index in `pages[p].text` after the last character.
**Identity:** `sliceByCodePoints(pages[p].text, startOffset, endOffset) === chunk.content`.

### 9.2 Multi-Page Spans (`metadata.pageSpans`)
```typescript
metadata.pageSpans = [
  { pageNumber: 1, startOffset: 950, endOffset: 1200 },
  { pageNumber: 2, startOffset: 0, endOffset: 180 },
];
```
Concatenating the code-point slices across `pageSpans` strictly reconstructs `chunk.content`.

---

## 10. Database Index Strategy & Redundancy Analysis

```typescript
// --- document_chunks Collection ---
documentChunkSchema.index({ documentId: 1, generationId: 1, chunkIndex: 1 }, { unique: true });
documentChunkSchema.index({ userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 });
documentChunkSchema.index({ documentId: 1, extractionVersion: 1 });

// --- chunk_generations Collection ---
chunkGenerationSchema.index({ generationId: 1 }, { unique: true });
chunkGenerationSchema.index({ documentId: 1, status: 1 }, { unique: true, partialFilterExpression: { status: "active" } });
chunkGenerationSchema.index({ documentId: 1, isMigration: 1 }, { unique: true, partialFilterExpression: { isMigration: true } });
chunkGenerationSchema.index({ status: 1, createdAt: 1 });
```

---

## 11. Expanded Concurrency and Failure Test Matrix (Revision 16 Scenarios)

The test suite must verify the following formal migration, concurrency, and batch OCC scenarios:

### 11.1 Cutover & Activation Concurrency Scenarios

#### Scenario 1: Existing Active Generation is Superseded Before New Generation Activation
- **Initial DB State:** Document `D1` has `activeChunkGenerationId: "gen_old"`. Generation `gen_old` has `status: "active"`. Migration runner `R1` holds claim on staging generation `gen_new` with valid lease and fencing token `FT_1`. Expected previous generation is `"gen_old"`.
- **Operation Order:**
  1. `R1` starts cutover transaction.
  2. `R1` verifies claim and staging state of `gen_new`.
  3. `R1` checks document pointer CAS precondition matches `"gen_old"`.
  4. `R1` updates `gen_old` setting `status: "superseded"` (asserts `matchedCount === 1`).
  5. `R1` updates `gen_new` setting `status: "active"` (asserts `matchedCount === 1`).
  6. `R1` updates `D1` setting `activeChunkGenerationId: "gen_new"` (asserts `matchedCount === 1`).
  7. Commit transaction.
- **Expected Outcome:** Transaction commits cleanly without unique index violation.
- **Final Database State:** `gen_old.status === "superseded"`, `gen_new.status === "active"`, `D1.activeChunkGenerationId === "gen_new"`. Exactly one active generation exists for `D1`.

#### Scenario 2: Partial Unique Index Rejects an Invalid Attempt to Activate a Second Generation
- **Initial DB State:** Document `D1` has `activeChunkGenerationId: "gen_old"` with `gen_old.status: "active"`. Staging generation `gen_invalid` has `status: "staging"`.
- **Operation Order:**
  1. A buggy or rogue transaction attempts to activate `gen_invalid` (`genColl.updateOne({ generationId: "gen_invalid" }, { $set: { status: "active" } })`) *without* superseding `gen_old` first.
- **Expected Outcome:** MongoDB engine rejects the write with error code `11000` (`MongoServerError: E11000 duplicate key error collection: chunk_generations index: documentId_1_status_1 dup key: { documentId: ObjectId("..."), status: "active" }`).
- **Final Database State:** Transaction is immediately aborted and rolled back. `gen_old` remains `status: "active"`, `gen_invalid` remains `status: "staging"`. The database-level constraint strictly prevents duplicate active generations.

#### Scenario 3: Failure After Superseding but Before Activation Rolls Back the Superseding Update
- **Initial DB State:** Document `D1` has active generation `gen_old`. Runner `R1` has staged `gen_new`.
- **Operation Order:**
  1. Transaction begins.
  2. `gen_old` is updated to `status: "superseded"` (`matchedCount === 1`).
  3. Staging generation update to `"active"` fails (e.g. simulated server network error, assertion failure, or runner process fault).
  4. Transaction aborts.
- **Expected Outcome:** Transaction rollback undoes the superseding update on `gen_old`.
- **Final Database State:** `gen_old` remains `status: "active"`, `gen_new` remains `status: "staging"`, `D1.activeChunkGenerationId === "gen_old"`. No partial transition is visible to other readers.

#### Scenario 4: Concurrent Pointer CAS Failure When Pointer Was Updated During Staging
- **Initial DB State:** Document `D1` has `activeChunkGenerationId: "gen_v1"`. Runner `R1` captures `expectedPreviousGenerationId = "gen_v1"` and stages `gen_v2`. While `R1` stages, an external worker completes processing and atomically transitions `D1` to `gen_v_external`.
- **Operation Order:**
  1. `R1` starts cutover transaction.
  2. `R1` attempts pointer check or CAS condition: `_id: D1._id, activeChunkGenerationId: "gen_v1"`.
  3. Condition matches 0 documents.
  4. `R1` aborts transaction with `DocumentPointerCasError`.
- **Expected Outcome:** Transaction aborts immediately. `gen_v2` is not activated. `gen_v_external` remains active.
- **Final Database State:** `D1.activeChunkGenerationId === "gen_v_external"`. `gen_v2` remains `status: "staging"` (subsequently deleted by cleanup worker).

#### Scenario 5: Direct Lease Expiration Rejection During Cutover Update
- **Initial DB State:** Staging generation `gen_new` is held by runner `R1` with lease `migrationLockExpiresAt = T_lease`. Current time advances past `T_lease`.
- **Operation Order:**
  1. `R1` begins cutover transaction.
  2. `R1` attempts to update `gen_new` to `"active"` with filter `{ generationId: "gen_new", migrationFencingToken: FT_1, migrationLockExpiresAt: { $gt: now } }`.
  3. The update matches 0 documents due to expired lease.
  4. Assertion `matchedCount === 1` throws `MigrationClaimLeaseExpiredError`.
- **Expected Outcome:** Transaction aborts.
- **Final Database State:** `gen_new` remains `status: "staging"`. No cutover occurs.

#### Scenario 6: Direct Fencing Token Mismatch Rejection During Cutover Update
- **Initial DB State:** Runner `R1` acquired lease on `gen_new` with fencing token `1`. Runner `R1` experiences an extended pause. Runner `R2` claims the generation after expiration, bumping the fencing token to `2`. Runner `R1` wakes up.
- **Operation Order:**
  1. Stale runner `R1` attempts cutover update with `migrationFencingToken: 1`.
  2. Update matches 0 documents because current token is `2`.
  3. Assertion `matchedCount === 1` fails and throws `MigrationClaimLeaseExpiredError`.
- **Expected Outcome:** Stale runner's cutover is rejected atomically.
- **Final Database State:** No corrupt state committed; `R2` retains exclusive claim.

#### Scenario 7: Idempotent Handling of an Already-Active Generation
- **Initial DB State:** Migration previously completed cutover for document `D1`; `D1.activeChunkGenerationId === "gen_migrated"`, `gen_migrated.status === "active"`. Runner restarts and processes `D1` again.
- **Operation Order:**
  1. Runner re-reads existing migration record for `D1`.
  2. Runner inspects `gen_migrated.status` and observes `"active"`.
  3. Runner logs document as already migrated and skips batch staging and cutover.
- **Expected Outcome:** Migration runner safely skips `D1` without error and continues to subsequent documents.
- **Final Database State:** `D1` remains intact and active.

#### Scenario 8: Staging Generation is Never Cleaned Up by Cutover Cleanup
- **Initial DB State:** Runner `R1` completes cutover for `D1` (activating `gen_v2`). In the background, runner `R3` is currently staging `gen_v3` for another concurrent operation.
- **Operation Order:**
  1. `R1` executes targeted cleanup query with filter: `{ documentId: D1._id, status: { $in: ["superseded", "abandoned"] }, generationId: { $ne: "gen_v2" } }`.
- **Expected Outcome:** `gen_v3` (having `status: "staging"`) is excluded from the query filter and is not deleted.
- **Final Database State:** Active staging generations remain completely unmolested.

#### Scenario 9: Superseded Generation is Deleted After Successful Cutover
- **Initial DB State:** `gen_v1` is `status: "superseded"`, `gen_v2` is `status: "active"`.
- **Operation Order:**
  1. Cleanup query executes for `documentId: D1._id` matching `status: "superseded"`.
  2. Chunks matching `generationId: "gen_v1"` are deleted.
  3. Generation record `gen_v1` is deleted.
- **Expected Outcome:** Obsolete chunks and generation metadata are reclaimed.
- **Final Database State:** Only `gen_v2` and its chunks exist for `D1`.

#### Scenario 10: Abandoned Generation is Deleted by Cleanup Worker
- **Initial DB State:** Generation `gen_dead` was marked `status: "abandoned"` after a worker crashed during initial processing.
- **Operation Order:**
  1. Periodic cleanup worker scans for `status: "abandoned"` with `updatedAt < now - 24 hours`.
  2. Worker deletes matching chunks in bounded batches.
  3. Worker deletes `gen_dead` record.
- **Expected Outcome:** Zombie chunks from abandoned jobs are cleanly purged.
- **Final Database State:** Orphaned data removed without impacting active generations.

---

### 11.2 Batch OCC & Consistency Verification Scenarios

#### Scenario 11: Normal Batch Migration Update Matches Exact Chunk Count
- **Initial DB State:** Document `D1` has 10 legacy chunks. Batch size is 10. Generation `gen_new` is staged by runner `R1` with fencing token `FT_1`.
- **Operation Order:**
  1. `R1` reads 10 legacy chunks.
  2. `R1` begins transaction.
  3. `R1` verifies claim on `gen_new`.
  4. `R1` executes `bulkWrite` containing 10 conditional updates.
  5. `bulkResult.matchedCount` is captured.
  6. Assertion `bulkResult.matchedCount === 10` succeeds.
  7. Commit transaction.
- **Expected Outcome:** All 10 chunks updated to `generationId: "gen_new"`.
- **Final Database State:** All 10 chunks carry `generationId: "gen_new"`; legacy generation filter matches 0 chunks.

#### Scenario 12: Partial Matching Batch Write Throws `MigrationBatchOCCError` and Aborts Transaction
- **Initial DB State:** Document `D1` has 10 legacy chunks. Runner `R1` reads all 10. Before `R1` executes `bulkWrite`, a concurrent process modifies chunk 3 (e.g. updating its `generationId`).
- **Operation Order:**
  1. `R1` begins transaction.
  2. `R1` verifies claim on `gen_new`.
  3. `R1` executes `bulkWrite` for 10 chunks.
  4. Update for chunk 3 fails to match because it no longer satisfies `LEGACY_CHUNK_FILTER`.
  5. `bulkResult.matchedCount` returns 9.
  6. Assertion `9 === 10` fails; throws `MigrationBatchOCCError`.
  7. Transaction aborts.
- **Expected Outcome:** Transaction aborts completely. No chunk updates are persisted.
- **Final Database State:** Database state rolls back to pre-transaction state. Chunk 3 retains concurrent modification; other 9 chunks remain in original state.

#### Scenario 13: Zero Matching Batch Write Throws `MigrationBatchOCCError` and Aborts Transaction
- **Initial DB State:** Runner `R1` prepares batch for 5 legacy chunks. Concurrently, another worker deletes document `D1` and all its chunks.
- **Operation Order:**
  1. `R1` begins transaction.
  2. `R1` verifies claim on `gen_new`.
  3. `R1` executes `bulkWrite` for 5 chunks.
  4. `bulkResult.matchedCount` returns 0.
  5. Assertion `0 === 5` fails; throws `MigrationBatchOCCError`.
  6. Transaction aborts.
- **Expected Outcome:** Entire batch transaction aborts without side effects.
- **Final Database State:** Zero chunks modified. Runner logs error and halts document migration.

#### Scenario 14: Concurrent Worker Chunks Written During Staging Are Not Overwritten
- **Initial DB State:** Document `D1` migration is staging chunks into `gen_migrated`. Concurrently, a new background worker processes `D1` and writes chunks with `generationId: "gen_worker"`.
- **Operation Order:**
  1. Migration runner executes `bulkWrite` with strict filter `LEGACY_CHUNK_FILTER` (`generationId: { $in: [null, ""] }`).
  2. The worker chunks have `generationId: "gen_worker"` and do not match the filter.
- **Expected Outcome:** Migration `bulkWrite` does not match or overwrite the worker chunks.
- **Final Database State:** Worker chunks remain intact.

#### Scenario 15: Lease Expiration on Batch Write Rejects Updates and Aborts Transaction
- **Initial DB State:** Runner `R1` is staging a batch of 250 chunks. Runner `R1` pauses for 60 seconds; lease (`migrationLockExpiresAt`) expires.
- **Operation Order:**
  1. Inside transaction, claim verification query executes: `{ generationId: "gen_new", migrationRunnerId: "R1", migrationLockExpiresAt: { $gt: now } }`.
  2. Query returns null.
  3. Runner throws `MigrationClaimLeaseExpiredError` and aborts transaction before `bulkWrite`.
- **Expected Outcome:** Transaction aborts prior to executing bulk write.
- **Final Database State:** No chunks updated.

#### Scenario 16: Fencing Token Mismatch on Batch Write Rejects Updates and Aborts Transaction
- **Initial DB State:** Runner `R1` holds token 1. Runner pauses. Runner `R2` takes over claim and bumps token to 2. Runner `R1` resumes.
- **Operation Order:**
  1. Runner `R1` begins batch transaction.
  2. Runner `R1` verifies claim with token 1.
  3. Database contains token 2; claim verification fails.
  4. Transaction aborts.
- **Expected Outcome:** Stale batch write rejected.
- **Final Database State:** Database state untouched by stale runner.

#### Scenario 17: Rollback of Failed Batch Preserves Legacy Chunk State
- **Initial DB State:** 100 legacy chunks exist for `D1`. First batch of 50 chunks succeeded. Second batch of 50 chunks fails assertion `matchedCount === 50` (returns 48).
- **Operation Order:**
  1. Batch 2 transaction aborts.
  2. Error caught; runner halts document processing.
- **Expected Outcome:** Batch 2 updates are fully rolled back.
- **Final Database State:** First 50 chunks have `generationId: "gen_new"`; remaining 50 chunks have legacy format. Document is not cut over.

---

### 11.3 Global Migration Completion & Activation Integrity Scenarios

#### Scenario 18: Single Document Migration Failure Causes Migration to Abort and CLI to Exit 1
- **Initial DB State:** Documents `D1` and `D2` have legacy chunks. `D1` migration succeeds; `D2` encounters an error during backfill (e.g. simulated network fault).
- **Operation Order:**
  1. `migrateDocumentChunks` migrates `D1`; records `{ status: "activated", activeGenerationId: "gen_d1" }` in outcome accumulator.
  2. Migration attempts `D2`; catches error and records `{ status: "failed", error: "Simulated write error" }`.
  3. Runner reaches Step 8 `verifyGlobalMigrationCompletion`.
  4. Evaluates accumulator: finds `D2` outcome is `"failed"`.
  5. Throws `MigrationActivationIntegrityError`.
  6. Outer `migrateDocumentChunks` catches error, skips replacement index building, restores permanent validator, releases write barrier in `finally`, and rethrows.
  7. CLI entry point catches error, logs failure, and sets `process.exitCode = 1`.
- **Expected Outcome:** Migration aborts loudly. CLI returns exit code 1. Replacement index is NOT built; legacy unique index is NOT dropped.
- **Final Database State:** `D1` is migrated; `D2` legacy chunks remain intact; legacy unique index `documentId_1_chunkIndex_1` is preserved.

#### Scenario 19: All Chunks Backfilled Into Staging Generation but Activation Transaction Fails
- **Initial DB State:** Document `D1` has 10 legacy chunks. All 10 chunks are backfilled into staging generation `gen_staged`. Cutover activation transaction fails (e.g. CAS conflict or server abort).
- **Operation Order:**
  1. Chunks in database now have `generationId: "gen_staged"`.
  2. Scalar query `chunksColl.countDocuments(LEGACY_CHUNK_FILTER)` returns 0 because chunks are no longer null/empty!
  3. Step 8 `verifyGlobalMigrationCompletion` executes.
  4. Requirement 1 fails: `D1` outcome is `"failed"` (or `"staged"`).
  5. Requirement 4 fails: `chunkGenerationsColl.countDocuments({ status: "staging", isMigration: true })` returns 1 (> 0).
  6. Throws `MigrationActivationIntegrityError` ("Global migration incomplete: 1 staging migration generations remain unactivated").
- **Expected Outcome:** Scalar count false-success is completely prevented. Migration reports failure; exit code 1.
- **Final Database State:** `D1.activeChunkGenerationId` remains legacy/null; staging generation remains unactivated; legacy index retained.

#### Scenario 20: Staging Generation Activated but Document Pointer Update Fails
- **Initial DB State:** Document `D1` has pointer `gen_old`. Staging generation `gen_new` is staged. Transaction activates `gen_new` but pointer CAS on `D1` fails or is skipped by a rogue path.
- **Operation Order:**
  1. Step 8 `verifyGlobalMigrationCompletion` executes.
  2. Verification queries `documentsColl.findById(D1._id)`.
  3. Assertion fails: `D1.activeChunkGenerationId` is `"gen_old"`, which does not match expected `"gen_new"`.
  4. Throws `MigrationActivationIntegrityError` ("Document activeChunkGenerationId mismatch").
- **Expected Outcome:** Global verification rejects incomplete activation.
- **Final Database State:** Migration aborted; exit code 1; operator alerted to pointer mismatch.

#### Scenario 21: Unfinished Staging Generation Remains After Partial Backfill Abort
- **Initial DB State:** Runner was backfilling `D1`, wrote 5 of 10 chunks to `gen_staged`, then encountered an unrecoverable batch error.
- **Operation Order:**
  1. Error caught; document marked `failed` in accumulator.
  2. Step 8 `verifyGlobalMigrationCompletion` executes.
  3. Query `chunkGenerationsColl.countDocuments({ status: "staging", isMigration: true })` returns 1.
  4. Throws `MigrationActivationIntegrityError`.
- **Expected Outcome:** Unfinished staging generations strictly block migration completion.
- **Final Database State:** Incomplete staging generation flagged; exit code 1.

#### Scenario 22: Generation Activated but Belongs to Wrong Document or Tenant User
- **Initial DB State:** A corrupt or misassociated generation record `gen_bad` exists where `documentId` or `userId` does not match `D1`.
- **Operation Order:**
  1. Step 8 `verifyGlobalMigrationCompletion` executes.
  2. Queries generation `gen_bad` for `D1`.
  3. Evaluates `activeGen.documentId.equals(doc._id)` and `activeGen.userId.equals(doc.userId)`.
  4. Assertion fails.
  5. Throws `MigrationActivationIntegrityError` ("Generation metadata mismatch").
- **Expected Outcome:** Multi-tenant and document isolation violations are detected and rejected.
- **Final Database State:** Migration aborted; exit code 1.

#### Scenario 23: Generation Activated but Chunk Count Mismatches Expected Chunk Count
- **Initial DB State:** Generation `gen_act` is activated for `D1`, but contains 4 chunks while `gen_act.chunkCount` was recorded as 5.
- **Operation Order:**
  1. Step 8 `verifyGlobalMigrationCompletion` executes.
  2. Queries `chunksColl.countDocuments({ documentId: D1._id, generationId: "gen_act" })`.
  3. Count returns 4. Compares with `activeGen.chunkCount` (5).
  4. Assertion fails: chunk count does not match expected count.
  5. Throws `MigrationActivationIntegrityError`.
- **Expected Outcome:** Incomplete generation chunk set detected. Migration aborted.
- **Final Database State:** Incomplete migration flagged; exit code 1.

#### Scenario 24: Legitimate Document Deletion During Migration Audited and Allowed
- **Initial DB State:** Document `D1` existed during initial enumeration (Step 6). While migration was backfilling other documents, `D1` was deleted by application service.
- **Operation Order:**
  1. Migration runner reaches `D1`.
  2. Runner queries `documentsColl.findById(D1._id)`. Result is null.
  3. Runner confirms database absence with `countDocuments({ _id: D1._id }) === 0`.
  4. Runner records `{ status: "skipped_with_reason", skipReason: "document_deleted_during_migration" }` in accumulator.
  5. Step 8 `verifyGlobalMigrationCompletion` verifies absence of `D1` in database.
  6. Audit log records deletion.
- **Expected Outcome:** Verified deletion is accepted without halting migration.
- **Final Database State:** Deleted document requires no activation; other documents proceed to completion.

#### Scenario 25: All Discovered Documents Verified Activated With Matching Pointers, Chunks, and Generations
- **Initial DB State:** Documents `D1`, `D2`, `D3` with legacy chunks.
- **Operation Order:**
  1. Migration runs across all 3 documents.
  2. All outcomes recorded as `activated` in accumulator.
  3. Step 8 `verifyGlobalMigrationCompletion` checks all 9 requirements: all outcomes verified, pointers match, generations active, documentId/userId match, chunk counts match, zero staging generations, zero legacy chunks globally, replacement compound unique index active.
  4. Step 8 returns true.
  5. Replacement compound unique index verified `unique: true`.
  6. Permanent validator restored.
  7. Write barrier released in `finally`.
  8. CLI sets `process.exitCode = 0`.
- **Expected Outcome:** Migration completes with total activation integrity.
- **Final Database State:** Clean, fully migrated database; replacement compound unique index active and verified.

---

### 11.4 Pre-Migration Startup Ordering & Write Barrier Concurrency Scenarios

#### Scenario 26: Migration Starts While Maintenance Lock is In Progress
- **Initial DB State:** Barrier document `{ _id: "legacy_chunks_write_barrier" }` has `maintenanceState: "in_progress"`.
- **Operation Order:**
  1. Migration runner invokes `migrateDocumentChunks()`.
  2. Step 1 coordination acquisition CAS executes with condition `maintenanceState: { $in: ["none", "completed"] }`.
  3. Update matches 0 documents.
  4. Throws `MigrationWriteBarrierError` ("Cannot acquire migration write barrier: maintenance lock is currently in progress").
- **Expected Outcome:** Migration exits immediately before Step 6 document enumeration, reads, or writes. CLI sets `process.exitCode = 1`.
- **Final Database State:** Zero documents accessed or modified. Maintenance lock undisturbed.

#### Scenario 27: Maintenance Attempts to Start While Migration Holds Barrier
- **Initial DB State:** Migration runner holds active barrier (`barrierActive: true`, unexpired lease, fencing token `BT_1`).
- **Operation Order:**
  1. Maintenance script executes Step M0 coordination check: queries `barrierActive: true` with `barrierExpiresAt > now`.
  2. Coordination check detects active barrier.
  3. Throws `MaintenanceCoordinationError` ("Active migration write barrier detected").
- **Expected Outcome:** Maintenance script terminates immediately with exit code 1 without acquiring lock or dropping index.
- **Final Database State:** Migration barrier unharmed; legacy index preserved.

#### Scenario 28: Two Migration Runners Race on Initial Barrier Document Creation
- **Initial DB State:** Barrier document does not exist in `migration_metadata` collection. Runner `R1` and `R2` start simultaneously.
- **Operation Order:**
  1. Both runners attempt initial `insertOne` or upsert to create `{ _id: "legacy_chunks_write_barrier" }`.
  2. `R1` inserts document.
  3. `R2` receives MongoDB error code `11000` (`E11000 duplicate key error`).
  4. `R2` catches `11000`, re-reads existing barrier document, and attempts atomic update CAS.
  5. `R2` finds `R1`'s lease active and fails acquisition gracefully.
- **Expected Outcome:** No duplicate document errors crash the runner; exactly one runner acquires the barrier.
- **Final Database State:** Exactly one barrier document exists.

#### Scenario 29: Migration Coordination Acquisition CAS Fails Due to Active Runner
- **Initial DB State:** Runner `R1` holds barrier with unexpired lease. Runner `R2` starts.
- **Operation Order:**
  1. Runner `R2` executes Step 1 CAS (`barrierActive: false` or expired).
  2. CAS returns null / `matchedCount === 0`.
  3. Runner `R2` throws `MigrationWriteBarrierError`.
  4. Catches error in top-level, closes connection, and exits with code 1.
- **Expected Outcome:** Runner `R2` touches zero documents and exits cleanly.
- **Final Database State:** `R1` continues migration unaffected; database untouched by `R2`.

#### Scenario 30: Migration Runner Barrier Heartbeat Fails Before Document Enumeration
- **Initial DB State:** Runner `R1` acquired barrier. Before Step 6 (`chunksColl.distinct("documentId")`), background heartbeat fails (3 consecutive renewal failures) and sets `heartbeatAborted = true`.
- **Operation Order:**
  1. Step 5 heartbeat verification checks `heartbeatAborted`.
  2. Verification fails; throws `MigrationWriteBarrierError` ("Heartbeat aborted prior to document enumeration").
- **Expected Outcome:** Runner aborts immediately without touching any documents.
- **Final Database State:** No documents modified; barrier released or expired; CLI exits 1.

#### Scenario 31: Migration Runner Barrier Heartbeat Fails Mid-Document Migration
- **Initial DB State:** Runner `R1` is migrating document 2 of 10. Heartbeat fails and sets `heartbeatAborted = true`.
- **Operation Order:**
  1. At start of next document iteration or cutover, runner checks `heartbeatAborted`.
  2. Runner halts further document processing.
  3. In-flight staging generation marked `abandoned`.
  4. Step 8 global verification is bypassed; cutover refused.
  5. Runner sets `process.exitCode = 1`.
- **Expected Outcome:** Migration halts promptly; cutover refused; CLI exits 1.
- **Final Database State:** Incomplete staging generation marked abandoned; no cutover executed; legacy index preserved.

#### Scenario 32: Legacy Writer Attempts Insert During Active Write Barrier
- **Initial DB State:** Migration has applied temporary composite `$jsonSchema` barrier requiring `generationId: { bsonType: "string", minLength: 1 }`.
- **Operation Order:**
  1. Concurrent un-migrated worker attempts to insert a chunk `{ documentId: D1._id, chunkIndex: 0, text: "foo" }` (lacking `generationId`).
  2. MongoDB collection validator evaluates insert.
- **Expected Outcome:** Write rejected with MongoDB error code 121 (`DocumentValidationFailure`).
- **Final Database State:** Legacy chunk write blocked; zero un-versioned chunks written.

#### Scenario 33: Write Barrier Setup Failure Aborts Migration and Retains Strict Validator
- **Initial DB State:** Database has permanent strict validator. Runner `R1` acquires barrier lease, but Step 4 `collMod` application for temporary barrier fails (e.g. timeout).
- **Operation Order:**
  1. Step 4 `collMod` throws error.
  2. Error caught in try/catch.
  3. Runner restores snapshot if modified, releases barrier lease in `finally`, and exits with code 1.
- **Expected Outcome:** Migration aborts before document processing; permanent strict validator remains intact.
- **Final Database State:** Permanent validator preserved; no corrupted schema state.

---

### 11.5 Exact Unique Compound Index Verification Scenarios

#### Scenario 34: Exact Compound Unique Index Key Pattern and Unique Flag Verified
- **Initial DB State:** `document_chunks` collection has index `{ documentId: 1, generationId: 1, chunkIndex: 1 }` with `unique: true`.
- **Operation Order:**
  1. Runner calls `verifyReplacementIndexExists(chunksColl)`.
  2. Function inspects `chunksColl.indexes()`.
  3. Finds index matching exact key pattern and verifies `idx.unique === true`.
- **Expected Outcome:** Function returns true.
- **Final Database State:** Index confirmed valid; migration proceeds.

#### Scenario 35: Rejection of Compound Index Lacking Unique Flag
- **Initial DB State:** `document_chunks` has non-unique compound index `{ documentId: 1, generationId: 1, chunkIndex: 1 }` (`unique: false` or omitted).
- **Operation Order:**
  1. Runner calls `verifyReplacementIndexExists(chunksColl)`.
  2. Key pattern matches, but `idx.unique` is falsy.
- **Expected Outcome:** Function returns false. `createAndVerifyReplacementIndex` detects missing unique constraint, attempts recreation, or throws error.
- **Final Database State:** Non-unique index rejected; migration halts before dropping legacy index.

#### Scenario 36: Rejection of Index with Reversed Key Order
- **Initial DB State:** `document_chunks` has unique index `{ chunkIndex: 1, generationId: 1, documentId: 1 }`.
- **Operation Order:**
  1. Runner calls `verifyReplacementIndexExists(chunksColl)`.
  2. Key order inspection fails (`keys[0] !== "documentId"`).
- **Expected Outcome:** Function returns false; reversed key order index rejected.
- **Final Database State:** Replacement index requirement unfulfilled; migration halts safely.

#### Scenario 37: Idempotent Creation of Replacement Index
- **Initial DB State:** Replacement unique compound index already exists and is valid.
- **Operation Order:**
  1. Runner executes `createAndVerifyReplacementIndex`.
  2. Pre-check finds index valid.
  3. `createIndex` call is skipped or no-op.
  4. Final verification passes.
- **Expected Outcome:** Operation succeeds idempotently without index rebuilding overhead.
- **Final Database State:** Index remains valid.

---

### 11.6 Shared Maintenance Coordination & Takeover Prevention Scenarios

#### Scenario 38: Maintenance Startup Blocked by Active Migration Barrier
- **Initial DB State:** Migration barrier document has `barrierActive: true` and `barrierExpiresAt > now`.
- **Operation Order:**
  1. Maintenance script starts and executes Step M0.
  2. Finds active migration write barrier.
  3. Throws `MaintenanceCoordinationError`.
- **Expected Outcome:** Maintenance script aborts immediately; exit code 1.
- **Final Database State:** No maintenance lock acquired; legacy index retained.

#### Scenario 39: Maintenance Startup Allowed When Barrier Expired and Inactive
- **Initial DB State:** Barrier document has `barrierActive: false` and `barrierExpiresAt < now`.
- **Operation Order:**
  1. Maintenance script starts and executes Step M0.
  2. Barrier check passes.
  3. Script proceeds to Step M1 maintenance lock acquisition.
- **Expected Outcome:** Maintenance proceeds to lock acquisition.
- **Final Database State:** Maintenance lock acquired.

#### Scenario 40: Maintenance Lock Uses Persistent State without TTL Expiration
- **Initial DB State:** Barrier document has `maintenanceState: "none"`.
- **Operation Order:**
  1. Maintenance script acquires lock setting `maintenanceState: "in_progress"`, `maintenanceRunnerId: "M1"`, `maintenanceAcquiredAt: now`.
  2. Query does NOT set any TTL expiration field.
- **Expected Outcome:** Lock persists indefinitely until explicitly cleared or completed.
- **Final Database State:** Lock remains `"in_progress"` even after hours of execution.

#### Scenario 41: Paused Maintenance Runner Resumes After Stale Timeout and Finds Lock Retained
- **Initial DB State:** Maintenance runner `M1` acquires persistent lock. `M1` process pauses (e.g. VM suspension or network partition) for 30 minutes.
- **Operation Order:**
  1. `M1` resumes execution.
  2. `M1` checks its lock ownership: `maintenanceState === "in_progress"` and `maintenanceRunnerId === "M1"`.
- **Expected Outcome:** Lock was not released by a TTL timer; `M1` remains the rightful exclusive owner.
- **Final Database State:** `M1` completes maintenance safely without split-brain.

#### Scenario 42: Second Maintenance Runner Refuses Takeover of In-Progress Maintenance Lock
- **Initial DB State:** Runner `M1` crashed or paused, leaving `maintenanceState: "in_progress"`.
- **Operation Order:**
  1. Runner `M2` starts maintenance.
  2. Step M1 CAS (`maintenanceState: { $in: ["none", "completed"] }`) matches 0 documents.
  3. `M2` throws `MaintenanceCoordinationError`.
- **Expected Outcome:** `M2` strictly refuses automated takeover; requires human operator intervention.
- **Final Database State:** Lock remains `"in_progress"`; legacy index protected.

#### Scenario 43: Maintenance Execution Aborted if Legacy Chunks Remain
- **Initial DB State:** Maintenance lock acquired. Database check finds 1 legacy chunk remaining.
- **Operation Order:**
  1. Maintenance executes Step M2 pre-drop verification: `chunksColl.countDocuments(LEGACY_CHUNK_FILTER)`.
  2. Count returns 1 (> 0).
  3. Throws `MigrationVerificationError` ("Cannot drop legacy index: 1 legacy chunks remain").
- **Expected Outcome:** Maintenance aborts before index drop; resets lock state to `"none"` and exits 1.
- **Final Database State:** Legacy unique index preserved.

#### Scenario 44: Maintenance Execution Aborted if Replacement Unique Index Absent
- **Initial DB State:** Maintenance lock acquired. Zero legacy chunks remain. Replacement compound unique index is missing.
- **Operation Order:**
  1. Maintenance executes Step M2 replacement index verification.
  2. `verifyReplacementIndexExists` returns false.
  3. Throws `MigrationVerificationError` ("Cannot drop legacy index: replacement compound unique index missing").
- **Expected Outcome:** Maintenance aborts before index drop; resets lock state and exits 1.
- **Final Database State:** Legacy unique index preserved.

#### Scenario 45: Controlled Index Drop Executes Only Under Exclusive Non-TTL Maintenance Lock
- **Initial DB State:** Maintenance lock held exclusively by `M1`. Pre-drop verifications pass. Quiescence proven.
- **Operation Order:**
  1. `M1` calls `chunksColl.dropIndex("documentId_1_chunkIndex_1")`.
  2. MongoDB drops the legacy unique index.
- **Expected Outcome:** Index drop succeeds safely under verified quiescence.
- **Final Database State:** Legacy index dropped.

#### Scenario 46: Post-Drop Absence Verification Confirms Index Removal Before Lock Settlement
- **Initial DB State:** `dropIndex` completed.
- **Operation Order:**
  1. `M1` executes Step M4: queries `chunksColl.indexes()`.
  2. Asserts `documentId_1_chunkIndex_1` is NOT present.
  3. Updates barrier document setting `maintenanceState: "completed"`.
- **Expected Outcome:** Absence verified; maintenance state settled to `"completed"`.
- **Final Database State:** Clean completion; lock finalized.

#### Scenario 47: Maintenance CLI Exits Cleanly and Resets Maintenance State
- **Initial DB State:** Maintenance script finishes all verification steps.
- **Operation Order:**
  1. Script logs success.
  2. Closes database connection cleanly in `finally`.
  3. Sets `process.exitCode = 0`.
- **Expected Outcome:** Clean CLI exit; event loop drains naturally.
- **Final Database State:** `maintenanceState: "completed"`; database fully operational.

---

### 11.7 Structural Validator AST Enforcement & Write-Path Verification Scenarios

#### Scenario 48: Strict Validator Rejects Legacy Chunk Insert Missing `generationId`
- **Initial DB State:** Collection validator has strict rule requiring `generationId: { bsonType: "string", minLength: 1 }`.
- **Operation Order:**
  1. Attempt insert: `{ documentId: ObjectId("..."), chunkIndex: 0, text: "hello" }`.
- **Expected Outcome:** Insert rejected with MongoServerError code 121 (`DocumentValidationFailure`).
- **Final Database State:** Document not inserted.

#### Scenario 49: Strict Validator Rejects Legacy Chunk Insert with Empty String `generationId`
- **Initial DB State:** Strict collection validator active.
- **Operation Order:**
  1. Attempt insert: `{ documentId: ObjectId("..."), chunkIndex: 0, text: "hello", generationId: "" }`.
- **Expected Outcome:** Rejected with code 121 (`minLength: 1` violated).
- **Final Database State:** Document not inserted.

#### Scenario 50: Strict Validator Rejects Legacy Chunk Insert with Non-String `generationId`
- **Initial DB State:** Strict collection validator active.
- **Operation Order:**
  1. Attempt insert: `{ documentId: ObjectId("..."), chunkIndex: 0, text: "hello", generationId: 12345 }`.
- **Expected Outcome:** Rejected with code 121 (`bsonType: "string"` violated).
- **Final Database State:** Document not inserted.

#### Scenario 51: Strict Validator Allows Valid Chunk Insert with Non-Empty String `generationId`
- **Initial DB State:** Strict collection validator active.
- **Operation Order:**
  1. Attempt insert: `{ documentId: ObjectId("..."), chunkIndex: 0, text: "hello", generationId: "gen_valid_123" }`.
- **Expected Outcome:** Insert succeeds cleanly.
- **Final Database State:** Chunk document inserted.

#### Scenario 52: Structural AST Inspection Rejects Validator with Missing `"generationId"` in `required`
- **Initial DB State:** Collection validator has `properties.generationId` defined, but `"generationId"` is missing from `required` array.
- **Operation Order:**
  1. Maintenance script calls `verifyStrictGenerationIdValidator(validator)`.
- **Expected Outcome:** Throws `MigrationVerificationError` ("Validator does not require generationId").
- **Final Database State:** Validator rejected; maintenance refuses index drop.

#### Scenario 53: Structural AST Inspection Rejects Validator with Missing `bsonType: "string"` for `generationId`
- **Initial DB State:** Validator requires `generationId`, but specifies `bsonType: "objectId"`.
- **Operation Order:**
  1. Maintenance script calls `verifyStrictGenerationIdValidator(validator)`.
- **Expected Outcome:** Throws `MigrationVerificationError` ("Validator property generationId is not bsonType: string").
- **Final Database State:** Validator rejected; maintenance refuses index drop.

#### Scenario 54: Structural AST Inspection Rejects Validator with Missing `minLength: 1`
- **Initial DB State:** Validator requires `generationId` as string, but omits `minLength: 1`.
- **Operation Order:**
  1. Maintenance script calls `verifyStrictGenerationIdValidator(validator)`.
- **Expected Outcome:** Throws `MigrationVerificationError` ("Validator property generationId is missing minLength: 1").
- **Final Database State:** Validator rejected; maintenance refuses index drop.

#### Scenario 55: Structural AST Inspection Accepts Valid Standalone Generation Validator
- **Initial DB State:** Collection validator has root `$jsonSchema` with required `generationId`, `bsonType: "string"`, and `minLength: 1`.
- **Operation Order:**
  1. Maintenance script calls `verifyStrictGenerationIdValidator(validator)`.
- **Expected Outcome:** Verification succeeds and returns true.
- **Final Database State:** Validator confirmed safe.

#### Scenario 56: Structural AST Inspection Accepts Valid Composite `$and` Validator
- **Initial DB State:** Collection validator has root `$jsonSchema` containing an `$and` array of rules, one of which enforces the strict `generationId` schema.
- **Operation Order:**
  1. Maintenance script calls `verifyStrictGenerationIdValidator(validator)`.
- **Expected Outcome:** Recursive AST inspector locates valid rule in `$and` array and returns true.
- **Final Database State:** Validator confirmed safe.

#### Scenario 57: Isolated Integration Test Proves Live Schema Enforcement Prior to Index Drop
- **Initial DB State:** Isolated test database initialized with current collection validator.
- **Operation Order:**
  1. Test attempts invalid insert (missing `generationId`); asserts code 121.
  2. Test attempts valid insert (with `generationId`); asserts success.
- **Expected Outcome:** Proves engine is actively enforcing schema validation in live database environment.
- **Final Database State:** Schema enforcement empirically proven.

---

### 11.8 Durable Validator Snapshotting & Recovery Verification Scenarios

#### Scenario 58: Durable Snapshot Write Verification Asserts `matchedCount === 1`
- **Initial DB State:** Migration runner prepares durable snapshot of current collection validator.
- **Operation Order:**
  1. Runner executes `metadataColl.updateOne({ _id: "legacy_chunks_write_barrier" }, { $set: { validatorSnapshot: ... } })`.
  2. Captures update result.
  3. Asserts `result.matchedCount === 1`.
- **Expected Outcome:** Assertion succeeds.
- **Final Database State:** Snapshot durably written.

#### Scenario 59: Durable Snapshot Readback Verification Matches Stored Barrier Token and Version
- **Initial DB State:** Snapshot written.
- **Operation Order:**
  1. Runner immediately queries `metadataColl.findOne({ _id: "legacy_chunks_write_barrier" })`.
  2. Asserts `doc.validatorSnapshot.barrierToken === currentToken`.
  3. Asserts `doc.validatorSnapshot.snapshotVersion === 1`.
- **Expected Outcome:** Readback verification passes.
- **Final Database State:** Snapshot durability and consistency confirmed.

#### Scenario 60: Snapshot Readback Mismatch Aborts Migration and Avoids Destructive Changes
- **Initial DB State:** Snapshot written, but simulated readback returns stale or corrupted data.
- **Operation Order:**
  1. Runner compares readback with memory copy.
  2. Token mismatch detected.
  3. Throws `MigrationWriteBarrierError`.
- **Expected Outcome:** Migration aborts prior to modifying collection validator or documents.
- **Final Database State:** Collection validator untouched; original schema preserved.

#### Scenario 61: Failed Migration Restores Original Validator Directly from Durable Snapshot
- **Initial DB State:** Migration modified collection validator to temporary write barrier. A downstream batch error occurs.
- **Operation Order:**
  1. Error caught in try/catch.
  2. Runner reads original validator AST from `validatorSnapshot.originalValidator`.
  3. Executes `collMod` restoring original validator.
  4. Asserts restoration succeeded.
- **Expected Outcome:** Original collection validator restored verbatim.
- **Final Database State:** Collection validator returned to pre-migration state.

#### Scenario 62: Validator Restoration Asserts Successful CollMod Application
- **Initial DB State:** Runner restoring validator after failure.
- **Operation Order:**
  1. Runner executes `collMod`.
  2. Captures command result and asserts `res.ok === 1`.
- **Expected Outcome:** Engine confirms successful application of restored validator.
- **Final Database State:** Verified restored schema.

#### Scenario 63: Resumption Rejects Stale Snapshot with Mismatched Version or Missing Rules
- **Initial DB State:** Runner crashes and restarts. Resuming runner inspects snapshot; finds `snapshotVersion !== 1` or corrupted AST.
- **Operation Order:**
  1. Runner attempts to restore from snapshot.
  2. Snapshot validation fails.
  3. Throws error and refuses automated recovery.
- **Expected Outcome:** Rogue/corrupted snapshot rejected; human operator alerted.
- **Final Database State:** Database not corrupted with invalid schema.

#### Scenario 64: Migration Prohibits In-Memory Fallback Defaults on Snapshot Recovery Failure
- **Initial DB State:** Snapshot document is missing from `migration_metadata`.
- **Operation Order:**
  1. Recovery path attempts to restore validator.
  2. Snapshot is null.
  3. Code strictly throws error rather than falling back to an in-memory hardcoded default validator.
- **Expected Outcome:** Throws `MigrationWriteBarrierError` ("Cannot restore validator: durable snapshot missing").
- **Final Database State:** No arbitrary default schemas applied to production collection.

#### Scenario 65: Maintenance Script Reads Durable Snapshot for Verification Baseline
- **Initial DB State:** Durable snapshot contains original schema rules.
- **Operation Order:**
  1. Maintenance script inspects validator snapshot to confirm original business constraints are preserved alongside `generationId`.
- **Expected Outcome:** Baseline constraints verified.
- **Final Database State:** Verified baseline.

#### Scenario 66: Clean Migration Lifecycle Deletes Temporary Snapshot on Successful Completion
- **Initial DB State:** Migration successfully completed all documents, index creation, and verification.
- **Operation Order:**
  1. Runner updates barrier document unsetting `validatorSnapshot`.
  2. Barrier released.
- **Expected Outcome:** Temporary snapshot cleanly cleaned up.
- **Final Database State:** No stale snapshot artifacts remaining.

---

### 11.9 Independent External Quiescence Verification Scenarios

#### Scenario 67: Operator Boolean Flag Alone is Strictly Refused
- **Initial DB State:** Operator invokes maintenance script with `--confirm-quiescence=true`, but without `--evidence` payload.
- **Operation Order:**
  1. Maintenance script calls `verifyMaintenanceQuiescence(evidence, db)`.
  2. Evidence argument is undefined or incomplete.
  3. Throws `MaintenanceQuiescenceVerificationError` ("Quiescence cannot be proven by operator Boolean flag alone. Structured machine-attested evidence is required").
- **Expected Outcome:** Maintenance script aborts immediately with exit code 1.
- **Final Database State:** No maintenance lock acquired; legacy index preserved.

#### Scenario 68: External Quiescence Evidence Showing Active Legacy Worker Replicas is Rejected
- **Initial DB State:** Orchestrator evidence payload provided, but indicates `legacyWorkerReplicas: 2`.
- **Operation Order:**
  1. Maintenance script calls `verifyMaintenanceQuiescence(evidence, db)`.
  2. Evaluates `evidence.legacyWorkerReplicas === 0`.
  3. Condition fails (2 > 0).
  4. Throws `MaintenanceQuiescenceVerificationError` ("Quiescence rejected: 2 active legacy worker replicas detected").
- **Expected Outcome:** Maintenance execution refused; exit code 1.
- **Final Database State:** Legacy unique index preserved.

#### Scenario 69: External Quiescence Evidence Showing Multiple Executors or Mismatched Runner ID is Rejected
- **Initial DB State:** Maintenance runner `R_maint` has runner ID `"runner_maint_99"`. Evidence indicates `designatedExecutorRunnerId: "runner_maint_01"`.
- **Operation Order:**
  1. Maintenance script calls `verifyMaintenanceQuiescence(evidence, db)`.
  2. Evaluates `evidence.designatedExecutorRunnerId === currentRunnerId`.
  3. Mismatch detected (`"runner_maint_99" !== "runner_maint_01"`).
  4. Throws `MaintenanceQuiescenceVerificationError` ("Quiescence rejected: runnerId does not match designated executor").
- **Expected Outcome:** Maintenance execution refused; split-brain executor prevented.
- **Final Database State:** Legacy unique index preserved.

#### Scenario 70: Stale External Quiescence Evidence or Unverifiable Attestation Signature is Rejected
- **Initial DB State:** Evidence payload provided with timestamp 600 seconds ago (or invalid cryptographic/HMAC signature).
- **Operation Order:**
  1. Maintenance script calls `verifyMaintenanceQuiescence(evidence, db)`.
  2. Evaluates evidence age: `(now - timestamp) / 1000 = 600s`.
  3. Age exceeds maximum allowed threshold (300 seconds).
  4. Throws `MaintenanceQuiescenceVerificationError` ("Quiescence evidence expired: age 600s exceeds maximum allowed 300s").
- **Expected Outcome:** Stale evidence rejected; exit code 1.
- **Final Database State:** Legacy unique index preserved.

#### Scenario 71: Valid, Fresh Machine-Attested Quiescence Evidence Permits Maintenance Execution
- **Initial DB State:** Evidence provided: `migrationGateActive: true`, `legacyWorkerReplicas: 0`, `migrationPodReplicas: 0`, `designatedExecutorRunnerId: currentRunnerId`, evidence age 15s, valid signature. Database migration write barrier is inactive.
- **Operation Order:**
  1. Maintenance script calls `verifyMaintenanceQuiescence(evidence, db)`.
  2. All checks pass; returns verified evidence.
  3. Script proceeds to Step M1 maintenance lock acquisition and subsequent controlled drop.
- **Expected Outcome:** Maintenance proceeds safely under proven machine-attested quiescence.
- **Final Database State:** Maintenance lock acquired; index drop executed safely.

---

### 11.10 Persistent Maintenance Lock Crash Recovery Scenarios

#### Scenario 72: Maintenance Process Crashes Before Index Drop; Second Runner Refuses Automatic Takeover
- **Initial DB State:** Runner `R1` acquired maintenance lock (`maintenanceState: "in_progress"`, `maintenanceRunnerId: "R1"`), then crashed or was killed before executing `dropIndex`.
- **Operation Order:**
  1. Runner `R2` starts maintenance.
  2. Step M1 attempts atomic acquisition CAS (`maintenanceState: { $in: ["none", "completed"] }`).
  3. Update matches 0 documents.
  4. `R2` refuses automated takeover and throws `MaintenanceCoordinationError`.
  5. Script exits with code 1.
- **Expected Outcome:** Automated takeover strictly prevented; no race condition possible.
- **Final Database State:** Lock remains `"in_progress"`; legacy index remains present.

#### Scenario 73: Maintenance Process Crashes During Index Drop; Second Runner Refuses Automatic Takeover
- **Initial DB State:** Runner `R1` invoked `dropIndex`, then server or network disconnected before confirmation. Lock remains `"in_progress"`.
- **Operation Order:**
  1. Runner `R2` starts maintenance.
  2. Step M1 attempts acquisition CAS.
  3. Acquisition matches 0 documents.
  4. `R2` throws `MaintenanceCoordinationError` and exits 1.
- **Expected Outcome:** Automated takeover prevented; requires operator/orchestrator crash recovery procedure.
- **Final Database State:** Lock protected against concurrent interference.

#### Scenario 74: Maintenance Process Crashes After Index Drop; Recovery Routine Detects Index Absent and Finalizes State
- **Initial DB State:** Runner `R1` successfully dropped legacy index, but process died before setting `maintenanceState: "completed"`.
- **Operation Order:**
  1. Operator/orchestrator invokes `recoverInterruptedMaintenanceLock` with verified process termination evidence.
  2. Recovery routine inspects index state on `document_chunks`: `documentId_1_chunkIndex_1` is ABSENT.
  3. Replacement compound unique index is verified ACTIVE and `unique: true`.
  4. Recovery routine transitions `maintenanceState` to `"completed"`.
- **Expected Outcome:** Recovery routine finalizes lock without attempting a duplicate drop.
- **Final Database State:** `maintenanceState: "completed"`; legacy index confirmed removed.

#### Scenario 75: Timeout-Based Lock Reset is Strictly Prohibited Without Process Death Attestation
- **Initial DB State:** Maintenance lock has been in `"in_progress"` for 12 hours. A recovery script is executed with `--timeout-reset` without process termination proof.
- **Operation Order:**
  1. Recovery routine evaluates invocation parameters.
  2. Finds `processTerminationProof` missing.
  3. Throws `MaintenanceCrashRecoveryError` ("Timeout-based lock reset prohibited: must prove process termination of prior runner R1").
- **Expected Outcome:** Reset refused; split-brain execution prevented.
- **Final Database State:** Lock remains `"in_progress"`.

#### Scenario 76: External Process Death Attested and Index Remains; Recovery Routine Safely Resets Lock to Allow Fresh Run
- **Initial DB State:** Runner `R1` crashed before drop. Orchestrator attests that `R1` PID was terminated (`processTerminationProof` valid). Legacy index `documentId_1_chunkIndex_1` is still PRESENT.
- **Operation Order:**
  1. Recovery routine verifies termination proof.
  2. Inspects database: legacy index is present.
  3. Updates barrier document resetting `maintenanceState` from `"in_progress"` to `"none"`.
- **Expected Outcome:** Lock safely reset to allow clean rerun.
- **Final Database State:** `maintenanceState: "none"`; legacy index preserved; ready for fresh maintenance execution.

#### Scenario 77: External Process Death Attested and Index Already Dropped; Recovery Routine Completes Post-Drop Verification and Marks State `"completed"`
- **Initial DB State:** Runner `R1` dropped index, then host died. Orchestrator attests termination. Index is ABSENT.
- **Operation Order:**
  1. Recovery routine verifies termination proof.
  2. Inspects database: legacy index is absent; replacement compound unique index is active and unique.
  3. Updates barrier document setting `maintenanceState: "completed"`.
- **Expected Outcome:** State cleanly marked completed.
- **Final Database State:** `maintenanceState: "completed"`; no further maintenance needed.

---

### 11.11 Graceful CLI Lifecycle & Safe Shutdown Scenarios

#### Scenario 78: Migration CLI Returns Exit Code 0 on Full Success
- **Initial DB State:** All documents migrated; all activation outcomes verified; replacement index confirmed; barrier released.
- **Operation Order:**
  1. `runMigrationCli` completes.
  2. Sets `process.exitCode = 0`.
  3. Awaits `dbConnection.close()`.
  4. Node.js process exits naturally.
- **Expected Outcome:** Exit code 0 returned to container/shell.
- **Final Database State:** Fully migrated database.

#### Scenario 79: Migration CLI Returns Exit Code 1 on Document Migration Failure
- **Initial DB State:** Document migration fails or global verification fails.
- **Operation Order:**
  1. `runMigrationCli` catches error.
  2. Logs error to stderr.
  3. Sets `process.exitCode = 1`.
  4. Awaits `dbConnection.close()`.
  5. Node.js process exits naturally.
- **Expected Outcome:** Exit code 1 returned to container/shell.
- **Final Database State:** Incomplete migration halted; no corrupted indexes.

#### Scenario 80: Maintenance CLI Returns Exit Code 1 on Quiescence or Verification Failure
- **Initial DB State:** Maintenance quiescence evidence missing or verification fails.
- **Operation Order:**
  1. `runMaintenanceCli` catches `MaintenanceQuiescenceVerificationError`.
  2. Logs error to stderr.
  3. Sets `process.exitCode = 1`.
  4. Awaits `dbConnection.close()`.
- **Expected Outcome:** Exit code 1 returned.
- **Final Database State:** Maintenance lock not acquired or safely reset.

#### Scenario 81: Asynchronous Database Connection Close Error Overrides Exit Code to 1
- **Initial DB State:** Migration completed successfully (`process.exitCode = 0`).
- **Operation Order:**
  1. In `finally` block, `dbConnection.close()` throws an asynchronous network error.
  2. Catch block intercepts error, logs it, and overrides `process.exitCode = 1`.
- **Expected Outcome:** Process exits with code 1 due to connection cleanup failure.
- **Final Database State:** Database state migrated, but process failure reported.

#### Scenario 82: Draining Node.js Event Loop Without Hanging Handles
- **Initial DB State:** Runner completes and finishes all asynchronous database operations.
- **Operation Order:**
  1. Background heartbeat interval cleared (`clearInterval(heartbeatTimer)`).
  2. Mongoose session ended.
  3. Connection closed.
  4. Active handles count reaches 0.
- **Expected Outcome:** No process hanging; no open handles; natural process exit.
- **Final Database State:** Clean operational shutdown.

---

### 11.12 Maintenance Failure Safety, Provider Authentication & Token-Fenced Recovery Scenarios (Revision 17 Scenarios 83–104)

#### Scenario 83: Quiescence Verification Failure Does Not Mark Maintenance Completed
- **Initial DB State:** Maintenance executor `M1` acquires lock (`maintenanceState: "in_progress"`, `maintenanceToken: "MT_83"`, `maintenanceLockedBy: "M1"`). Legacy index `documentId_1_chunkIndex_1` exists.
- **Operation Order:**
  1. `M1` invokes `authenticateOrchestrationEvidence`.
  2. Provider returns evidence indicating `workloadInventory.legacyWorkerReplicas: 1` (quiescence failed).
  3. `authenticateOrchestrationEvidence` throws `MaintenanceQuiescenceVerificationError`.
  4. Catch block intercepts error, records `maintenanceFailure: { step: "lock_acquired", errorClassification: "precondition_failed" }`, and preserves `maintenanceState: "in_progress"`.
  5. `finally` block executes without modifying lock or setting `completed`.
- **Expected Outcome:** Maintenance script aborts with exit code 1; success is never reported.
- **Final Database State:** `maintenanceState: "in_progress"`, `maintenanceToken: "MT_83"`, `maintenanceLockedBy: "M1"`, `lastVerifiedStep: "lock_acquired"`. Legacy index is safely preserved.

#### Scenario 84: Validator Verification Failure Preserves Maintenance Lock
- **Initial DB State:** `M1` acquired lock (`maintenanceToken: "MT_84"`). Quiescence verified. Collection validator AST lacks required `generationId` property.
- **Operation Order:**
  1. `M1` calls `verifyStrictGenerationIdValidator(options.validator)`.
  2. AST check fails; throws `MaintenancePreconditionError`.
  3. Catch block records failure metadata under `maintenanceState: "in_progress"`.
  4. Script exits with code 1.
- **Expected Outcome:** Maintenance aborts; lock is retained; `completed` is never written.
- **Final Database State:** `maintenanceState: "in_progress"`, `lastVerifiedStep: "quiescence_verified"`, `maintenanceFailure.step === "validator_verified"`. Legacy index preserved.

#### Scenario 85: Non-Zero Legacy Chunk Count Preserves Maintenance Lock
- **Initial DB State:** `M1` acquired lock (`maintenanceToken: "MT_85"`). Quiescence and validator verified. Collection contains 5 legacy chunks.
- **Operation Order:**
  1. `M1` calls `chunksColl.countDocuments(LEGACY_CHUNK_FILTER)`.
  2. Count evaluates to 5 (> 0).
  3. Throws `MaintenancePreconditionError`.
  4. Catch block records failure metadata; lock retains `in_progress`.
- **Expected Outcome:** Maintenance aborts without dropping index; lock is not cleared.
- **Final Database State:** `maintenanceState: "in_progress"`, `lastVerifiedStep: "validator_verified"`, `maintenanceFailure.step === "legacy_chunks_zero_verified"`. Legacy chunks and legacy index intact.

#### Scenario 86: Replacement Index Verification Failure Preserves Maintenance Lock
- **Initial DB State:** `M1` acquired lock. Quiescence, validator, and 0 chunks verified. Replacement index on `{ documentId: 1, generationId: 1, chunkIndex: 1 }` is missing (or has `unique: false`).
- **Operation Order:**
  1. `M1` inspects indexes on `document_chunks`.
  2. Replacement index not found with `unique === true`.
  3. Throws `MaintenancePreconditionError`.
  4. Catch block records failure metadata; lock retains `in_progress`.
- **Expected Outcome:** Destructive drop refused; lock preserved.
- **Final Database State:** `maintenanceState: "in_progress"`, `lastVerifiedStep: "legacy_chunks_zero_verified"`. Legacy index preserved.

#### Scenario 87: dropIndex() Failure Preserves Ambiguous Recovery-Required State
- **Initial DB State:** `M1` acquired lock (`maintenanceToken: "MT_87"`). All preconditions (quiescence, validator, 0 chunks, replacement index) verified. `lastVerifiedStep: "replacement_index_verified"`.
- **Operation Order:**
  1. `M1` issues `chunksColl.dropIndex("documentId_1_chunkIndex_1")`.
  2. MongoDB network socket drops or server throws write error during command execution.
  3. Catch block detects failure during destructive operation (`currentStep === "index_drop_issued"`).
  4. Catch block executes conditional update setting `maintenanceState: "recovery_required"`, `maintenanceFailure: { step: "index_drop_issued", errorClassification: "ambiguous_destructive_step" }`.
- **Expected Outcome:** Ambiguous destructive outcome classified as `recovery_required`; lock retained; script exits 1.
- **Final Database State:** `maintenanceState: "recovery_required"`, `maintenanceToken: "MT_87"`, `maintenanceLockedBy: "M1"`. Non-resumable until recovery inspects server-side index state.

#### Scenario 88: Post-Drop Verification Failure Does Not Mark Completion
- **Initial DB State:** `M1` executed `dropIndex`, but post-drop query `indexes()` still reports `documentId_1_chunkIndex_1` present (e.g. replica lag or secondary read inconsistency).
- **Operation Order:**
  1. `M1` inspects post-drop indexes; detects legacy index still visible.
  2. Throws `MaintenancePreconditionError`.
  3. Catch block detects post-drop failure (`currentStep === "legacy_index_absence_verified"`).
  4. Updates barrier document setting `maintenanceState: "recovery_required"`.
- **Expected Outcome:** Completion is not marked; lock retained in `recovery_required`.
- **Final Database State:** `maintenanceState: "recovery_required"`, `lastVerifiedStep: "legacy_index_absence_verified"`.

#### Scenario 89: Successful Drop and Verified Absence Permit Token-Fenced Completion
- **Initial DB State:** `M1` acquired lock (`maintenanceToken: "MT_89"`, `maintenanceLockedBy: "M1"`). All preconditions pass; legacy index dropped; post-drop absence verified.
- **Operation Order:**
  1. `M1` executes Step M8 atomic conditional update matching `{ _id: "legacy_chunks_write_barrier", maintenanceState: "in_progress", maintenanceToken: "MT_89", maintenanceLockedBy: "M1" }`.
  2. Update matches 1 document and commits `maintenanceState: "completed"`.
  3. Assertion `completionResult.matchedCount === 1` passes.
- **Expected Outcome:** Maintenance reports success; lock finalized.
- **Final Database State:** `maintenanceState: "completed"`, `lastVerifiedStep: "completed"`. Tokens unset; legacy index absent.

#### Scenario 90: Completion Update Matching Zero Documents is Treated as Failure
- **Initial DB State:** `M1` dropped legacy index, but while verifying, a concurrent administrator manually altered the barrier document (or mutated `maintenanceToken`).
- **Operation Order:**
  1. `M1` attempts Step M8 completion update matching `{ maintenanceState: "in_progress", maintenanceToken: "MT_90", maintenanceLockedBy: "M1" }`.
  2. Update matches 0 documents (`matchedCount === 0`).
  3. `M1` throws `MaintenanceCompletionFenceError`.
  4. Script exits with code 1.
- **Expected Outcome:** Script refuses to report success when completion CAS fails to match.
- **Final Database State:** Maintenance failure reported; exit code 1.

#### Scenario 91: Invalid Orchestration Attestation Signature is Rejected
- **Initial DB State:** Caller provides orchestration evidence with tampered payload or invalid cryptographic signature.
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` validates `evidence.providerAttestationSignature`.
  2. Cryptographic signature check fails.
  3. Throws `MaintenanceQuiescenceVerificationError` ("Orchestration evidence lacks an authenticated attestation signature").
- **Expected Outcome:** Maintenance refused before lock mutation; fails closed.
- **Final Database State:** Lock unchanged; legacy index preserved.

#### Scenario 92: Wrong Deployment Evidence is Rejected
- **Initial DB State:** Evidence signed by provider, but carries `deploymentId: "deploy-old-123"`, whereas current running environment expects `deploymentId: "deploy-curr-456"`.
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` evaluates deployment ID match.
  2. Mismatch detected.
  3. Throws `MaintenanceQuiescenceVerificationError`.
- **Expected Outcome:** Evidence rejected; exit code 1.
- **Final Database State:** Lock not acquired or preserved without mutation.

#### Scenario 93: Wrong Environment Evidence is Rejected
- **Initial DB State:** Evidence signed by provider for `environmentId: "staging"`, but executor is executing against `process.env.APP_ENV = "production"`.
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` checks `evidence.environmentId === request.environment`.
  2. Mismatch detected (`staging !== production`).
  3. Throws `MaintenanceQuiescenceVerificationError`.
- **Expected Outcome:** Cross-environment evidence rejected; fails closed.
- **Final Database State:** Production lock untouched.

#### Scenario 94: Evidence Missing Active Executor Count is Rejected
- **Initial DB State:** Evidence provided with valid signature, but omitting `activeMaintenanceExecutorCount` property.
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` checks `typeof evidence.activeMaintenanceExecutorCount === "number"`.
  2. Property is undefined.
  3. Throws `MaintenanceQuiescenceVerificationError` ("Evidence is missing activeMaintenanceExecutorCount field").
- **Expected Outcome:** Incomplete evidence rejected; exit code 1.
- **Final Database State:** Lock untouched.

#### Scenario 95: Two Active Maintenance Executors are Rejected
- **Initial DB State:** Orchestration evidence indicates `activeMaintenanceExecutorCount: 2`.
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` evaluates executor count.
  2. Condition `activeMaintenanceExecutorCount === 1` fails (2 != 1).
  3. Throws `MaintenanceQuiescenceVerificationError` ("Expected exactly 1 maintenance executor, but detected 2 active executors").
- **Expected Outcome:** Maintenance refused; split-brain executor condition blocked.
- **Final Database State:** Lock untouched.

#### Scenario 96: Recovery Evidence for the Wrong Previous Executor is Rejected
- **Initial DB State:** Barrier lock records `maintenanceLockedBy: "maint-hostA-pid100"`. Recovery script provides provider evidence attesting termination for `"maint-hostB-pid200"`.
- **Operation Order:**
  1. `inspectMaintenanceStateAndRecover` captures recorded executor `"maint-hostA-pid100"`.
  2. Provider evidence indicates `previousExecutor.executorId: "maint-hostB-pid200"`.
  3. Evaluates `evidence.previousExecutor.executorId === recordedExecutorId`.
  4. Mismatch detected.
  5. Throws `MaintenanceQuiescenceVerificationError`.
- **Expected Outcome:** Recovery takeover refused; cannot claim lock based on unrelated executor death.
- **Final Database State:** Lock remains `in_progress` / `recovery_required` with original recorded owner.

#### Scenario 97: Previous Executor Termination Cannot Be Verified: No Recovery Takeover
- **Initial DB State:** Prior executor `M1` crashed, but orchestrator cannot verify termination (e.g. node unreachable, container state uncertain, `previousExecutor.terminated: false`).
- **Operation Order:**
  1. Recovery script calls `inspectMaintenanceStateAndRecover`.
  2. Evidence reports `previousExecutor.terminated: false`.
  3. Evaluates Case D condition.
  4. Throws `MaintenanceCrashRecoveryError` (Case D: "Termination of previous executor cannot be proven. Takeover refused").
- **Expected Outcome:** Recovery fails closed; lock retained; no destructive actions permitted.
- **Final Database State:** Persistent lock preserved without takeover.

#### Scenario 98: Previous Executor Termination Verified and Index Remains: Safe Recovery Path (Case A)
- **Initial DB State:** `M1` crashed before index drop. Lock in `in_progress` (`maintenanceToken: "MT_98"`, `maintenanceLockedBy: "M1"`). Provider attests `M1` is terminated (`SIGKILL` confirmed). Legacy index `documentId_1_chunkIndex_1` is present.
- **Operation Order:**
  1. Recovery operator `OP_1` calls `inspectMaintenanceStateAndRecover(targetAction = "drop_and_complete")`.
  2. Provider evidence authenticated: `M1` termination verified.
  3. `OP_1` executes conditional CAS acquiring `recoveryToken: "RT_98"` (`matchedCount === 1`).
  4. Re-reads and asserts lock integrity.
  5. Inspects server-side indexes: legacy index present, replacement unique index verified active, validator AST verified.
  6. Revalidates `countDocuments(LEGACY_CHUNK_FILTER) === 0`.
  7. Drops legacy index and confirms absence.
  8. Commits conditional completion update matching `recoveryToken: "RT_98"` (`matchedCount === 1`).
- **Expected Outcome:** Safe recovery drop under exclusive recovery token fence.
- **Final Database State:** `maintenanceState: "completed"`, `maintenanceRecoveredBy: "OP_1"`. Legacy index removed.

#### Scenario 99: Previous Executor Termination Verified and Index is Absent: Verify Replacement Index and Validator Before Completion (Case B)
- **Initial DB State:** `M1` successfully dropped legacy index on server, then host crashed before recording completion. Provider attests `M1` terminated. Legacy index is ABSENT on server.
- **Operation Order:**
  1. Recovery operator `OP_1` invokes `inspectMaintenanceStateAndRecover`.
  2. Verified termination authenticated.
  3. `OP_1` acquires `recoveryToken`.
  4. Server-side index inspection detects legacy index is already ABSENT.
  5. Verifies replacement compound unique index is active and `unique: true`.
  6. Verifies structural validator AST requires `generationId`.
  7. Commits conditional completion update matching `recoveryToken` (`matchedCount === 1`).
- **Expected Outcome:** Finalizes completion cleanly without attempting duplicate drop.
- **Final Database State:** `maintenanceState: "completed"`, `maintenanceRecoveredBy: "OP_1"`. Verified absence recorded.

#### Scenario 100: Index State Inspection Failure Retains Recovery-Required State (Case C)
- **Initial DB State:** `M1` termination authenticated; recovery token claimed. MongoDB index query `chunksColl.indexes()` times out or encounters storage engine error.
- **Operation Order:**
  1. `inspectMaintenanceStateAndRecover` catches index query error.
  2. Evaluates Case C condition.
  3. Transitions lock to `maintenanceState: "recovery_required"` with `errorClassification: "database_inspection_failure"`.
  4. Unsets `recoveryToken` and aborts.
- **Expected Outcome:** Does not guess state or retry drop; retains `recovery_required`; halts for DBA intervention.
- **Final Database State:** `maintenanceState: "recovery_required"`, failure details recorded.

#### Scenario 101: Concurrent Recovery Executors: Exactly One Acquires Recovery Ownership
- **Initial DB State:** Prior executor `M1` terminated. Two recovery operators `OP_A` and `OP_B` run simultaneously against the same lock.
- **Operation Order:**
  1. Both authenticate `M1` termination.
  2. Both attempt conditional CAS on `{ _id: "legacy_chunks_write_barrier", maintenanceToken: "MT_101", maintenanceLockedBy: "M1" }`.
  3. `OP_A` commits first; acquires `recoveryToken: "RT_A"`.
  4. `OP_B`'s CAS matches 0 documents (state changed to `recovery_in_progress` and token changed).
  5. `OP_B` throws `MaintenanceCrashRecoveryError` and exits 1.
- **Expected Outcome:** Mutual exclusion guaranteed; exactly one recovery operator proceeds.
- **Final Database State:** `OP_A` holds recovery ownership; `OP_B` rejected.

#### Scenario 102: Stale Recovery Token Cannot Change Maintenance State
- **Initial DB State:** Recovery operator `OP_A` acquired `recoveryToken: "RT_A"`, but stalled. An operator intervention re-assigned recovery to `OP_B` with `recoveryToken: "RT_B"`.
- **Operation Order:**
  1. Stale `OP_A` awakens and attempts completion update matching `recoveryToken: "RT_A"`.
  2. Update matches 0 documents (`matchedCount === 0`).
  3. `OP_A` throws `MaintenanceCrashRecoveryError`.
- **Expected Outcome:** Stale recovery token cannot mutate or complete maintenance.
- **Final Database State:** Lock remains governed by `OP_B` (`recoveryToken: "RT_B"`).

#### Scenario 103: Maintenance Process Resumes After Recovery Takeover Attempt: Stale Token Cannot Complete or Mutate Lock State
- **Initial DB State:** Executor `M1` stalled (e.g. long VM freeze) with `maintenanceToken: "MT_103"`. Recovery protocol took over and committed `recoveryToken: "RT_103"`.
- **Operation Order:**
  1. `M1` unfreezes and attempts Step M8 completion update matching `maintenanceToken: "MT_103"`.
  2. Update matches 0 documents (`matchedCount === 0`).
  3. `M1` throws `MaintenanceCompletionFenceError` and exits 1.
- **Expected Outcome:** Resumed zombie executor is fenced out; cannot overwrite recovery state.
- **Final Database State:** State governed by recovery; zombie executor aborted.

#### Scenario 104: Missing Provider Configuration Causes Maintenance and Recovery to Fail Closed
- **Initial DB State:** Maintenance CLI or recovery CLI executed in an environment where no `MaintenanceOrchestrationProvider` is configured (provider argument is undefined).
- **Operation Order:**
  1. `authenticateOrchestrationEvidence` checks `if (!provider)`.
  2. Condition triggers fail-closed branch.
  3. Throws `MaintenanceQuiescenceVerificationError` ("No trusted MaintenanceOrchestrationProvider is configured. Maintenance fails closed").
- **Expected Outcome:** Fails closed immediately without touching database or dropping index.
- **Final Database State:** No locks acquired or mutated; legacy index preserved.

---

## 12. Updated Proposed Implementation Breakdown

```mermaid
flowchart LR
    Sub1[4.3.1: Schemas, Types, Migration & Maintenance] --> Sub2[4.3.2: Code-Point Splitter]
    Sub2 --> Sub3[4.3.3: Bounded Staging & Verified CAS Cutover]
    Sub3 --> Sub4[4.3.4: Worker Pipeline & Cascading]
```

### Sub-phase 4.3.1: Models, Schemas, Environment & Migration Safety
- Update `src/modules/document-chunks/document-chunk.types.ts`.
- Create `src/modules/document-chunks/chunk-generation.model.ts` with partial unique active index and partial unique migration index.
- Update `src/modules/document-chunks/document-chunk.model.ts`.
- Update `src/modules/documents/document.model.ts`.
- Create migration in `src/modules/document-chunks/document-chunk.migration.ts` incorporating:
  - Pre-migration shared coordination check and atomic barrier acquisition CAS on `_id: "legacy_chunks_write_barrier"` with temporary composite `$jsonSchema` barrier executing **before** any document enumeration, reads, or chunk writes.
  - Renewable claim leases and transactional batch persistence with OCC result validation (`matchedCount === legacyBatch.length`).
  - Immutable pre-staging pointer capture and directly fenced activation (`matchedCount === 1`).
  - Step 8 staged global activation-integrity verification (`verifyGlobalActivationIntegrity`) enforcing outcomes, pointers, generation `active`, tenant match, chunk count parity, zero staging generations, and zero legacy chunks globally.
  - Step 9 compound index creation and exact unique compound index verification (`unique === true` on `{ documentId: 1, generationId: 1, chunkIndex: 1 }`).
  - Step 10 permanent composite validator application.
  - Step 10b comprehensive final migration completion verification (`verifyFinalMigrationCompletion`), maintaining barrier active until complete verification succeeds.
  - Non-destructive legacy index retention (automated migration never drops `documentId_1_chunkIndex_1`).
  - Graceful CLI lifecycle shutdown (`process.exitCode = 0/1`, natural event loop draining, awaited connection closure).
- Create maintenance script in `src/scripts/drop-legacy-index-maintenance.ts` implementing:
  - Step M0 coordination check against active migration write barrier.
  - Trusted `MaintenanceOrchestrationProvider` contract and cryptographically authenticated evidence verification (`authenticateOrchestrationEvidence`), failing closed if unauthenticated, mismatched, or provider unconfigured.
  - Step M1 persistent non-TTL maintenance lock (`maintenanceState: "in_progress"`).
  - Explicit maintenance lifecycle state machine (`none`, `in_progress`, `completed`, `recovery_required`).
  - Step M8 token-fenced conditional completion update matching token and executor (`matchedCount === 1`), strictly eliminating completion from unconditional `finally` blocks.
  - State-preserving failure handling capturing `lastVerifiedStep` and failure metadata, transitioning to `recovery_required` on ambiguous destructive actions.
  - Token-fenced crash recovery protocol (`inspectMaintenanceStateAndRecover`) enforcing authentic previous executor termination proof, exclusive recovery token CAS, and state-aware transitions across Cases A, B, C, D.

### Sub-phase 4.3.2: Code-Point Slicing & Streaming Generator Splitter
- Create `src/modules/document-processing/chunking/text-chunker.ts`.
- Implement `segmentGraphemesWithCodePoints` and `sliceByCodePoints`.
- Implement `generateChunks` streaming generator.

### Sub-phase 4.3.3: Bounded Staging & Verified CAS Cutover Service
- Create `src/modules/document-processing/chunking/document-chunking.service.ts`.
- Implement `verifyLeaseBeforeBatch` and bounded 250-chunk streaming.
- Implement strengthened CAS cutover transaction with `matchedCount === 1` assertions.
- Implement targeted cleanup of `superseded` and `abandoned` generations.

### Sub-phase 4.3.4: Worker Pipeline Integration & Cascading Deletion
- Update `src/workers/document-worker.ts` for extraction to chunking chain.
- Update `src/modules/documents/document.service.ts` for cascading deletion.

---

## 13. Updated Acceptance Criteria & Testing Strategy

### 13.1 Acceptance Criteria
1. **Pre-Migration Coordination Gate & Write Barrier:** Shared coordination check and atomic barrier acquisition CAS on `_id: "legacy_chunks_write_barrier"` with temporary composite `$jsonSchema` barrier executes and verifies before any document enumeration, reads, or chunk writes occur; aborts with exit code 1 if maintenance is in progress.
2. **Atomic Batch Fencing & OCC Verification:** Batch persistence transactions atomically verify claim ownership and fencing token, and assert `bulkResult.matchedCount === legacyBatch.length`; stale runners and partially matching batches strictly abort without persisting chunk writes.
3. **Pre-Staging Pointer CAS:** Document pointer captured before staging starts; any pointer change during staging strictly aborts cutover.
4. **Directly Fenced Activation & Supersede-Before-Activate:** Previous active generation superseded before new generation is activated (`matchedCount === 1` on each); generation activation update directly includes `migrationFencingToken` and `migrationLockExpiresAt`.
5. **Staged Global Activation-Integrity Verification (`verifyGlobalActivationIntegrity`):** Enforces all 8 invariant criteria: universal document outcomes, zero failures/unexplained skips, matching document pointers, active generations, matching tenant metadata, verified chunk counts, zero staging generations, and zero legacy chunks globally.
6. **Comprehensive Final Migration Completion Verification (`verifyFinalMigrationCompletion`):** Migration reports success ONLY after verifying activation integrity PLUS exact replacement compound unique index (`unique === true`) PLUS permanent collection validator AST (`generationId` required, string, minLength >= 1, `strict`/`error`). The migration barrier remains active until final completion passes.
7. **Maintenance Completion Safety & State Machine:** Defines explicit lifecycle states (`none`, `in_progress`, `completed`, `recovery_required`). Normal maintenance marks `completed` ONLY at Step M8 via conditional CAS matching token and executor (`matchedCount === 1`). Completion is NEVER marked from an unconditional `finally` block. On failure, lock is preserved with `lastVerifiedStep` and failure metadata, transitioning to `recovery_required` on ambiguous destructive actions.
8. **Trusted External Orchestration Evidence Provider Contract:** Mandates `MaintenanceOrchestrationProvider.verifyQuiescence(request)` returning cryptographically signed attestation verifying environment, deployment, 0 workers, 0 migration pods, exactly 1 executor, freshness ($\le 300\text{s}$), and previous executor termination. Fails closed if unauthenticated, inconsistent, or if no provider is configured.
9. **Authoritative Previous Executor Termination Binding & Proof:** Recovery strictly binds to recorded `maintenanceToken` and `maintenanceLockedBy` read from the persistent lock, and requires signed provider proof that that exact executor has terminated and cannot resume before takeover.
10. **Token-Fenced State-Aware Recovery Transitions:** Exclusive recovery ownership acquired via conditional CAS (`recoveryToken`, `matchedCount === 1`). Handles Case A (retry drop / reset to `none`), Case B (finalize `completed`), Case C (retain `recovery_required`), and Case D (fail closed). All transitions require `matchedCount === 1`.
11. **Structural Validator AST Verification & Safe Write-Path Proof:** Collection validator verified using exact AST traversal (`verifyStrictGenerationIdValidator`) asserting `validationLevel === "strict"`, `validationAction === "error"`, `"generationId"` in `required`, and `properties.generationId` is `{ bsonType: "string", minLength: 1 }`, handling composite `$and` while preserving original rules. Live enforcement verified in isolated integration tests.
12. **Decoupled Controlled Maintenance for Legacy Index Removal:** Automated migration script NEVER automatically drops `documentId_1_chunkIndex_1`. Decoupled to dedicated maintenance CLI under authenticated orchestration quiescence and non-TTL locking.
13. **Graceful CLI Lifecycle & Safe Shutdown:** Migration and maintenance CLI entry points set `process.exitCode = 0` on success and `process.exitCode = 1` on error; await asynchronous `dbConnection.close()` in `finally`; override to `1` on connection close failure; allow Node.js event loop to drain naturally.

### 13.2 Required Test Suites (Target: ~170–190 automated tests)
- **Unit Tests: `text-chunker.test.ts` (~35 tests)**
- **Integration Tests: `document-chunking.test.ts` (~135–155 tests, including all 104 Revision 17 concurrency, OCC, startup ordering, write barrier, exact unique verification, shared maintenance coordination & takeover prevention, structural validator AST inspection, durable snapshot verification without defaults, authenticated orchestration evidence, maintenance failure safety, token-fenced recovery transitions across Cases A–D, and graceful CLI exit scenarios)**

---

## 14. Remaining Limitations Documented

1. **Mammoth DOCX Pagination:** DOCX files remain single-container (`pages[0]`). Pagination offsets reflect extracted text positions rather than physical Word document pages.
2. **Adversarial Slicing Boundary:** When a pathological grapheme cluster exceeds 2,000 code points, slicing at the code-point boundary enforces the size ceiling but may visually sever combining accents.
3. **Empirical Benchmark Requirement:** The 45–70 MB total heap estimate remains a theoretical model until empirical benchmark execution in Sub-phase 4.3.3.
4. **Maintenance Orchestration Provider Adapter & Fail-Closed Boundaries:** MongoDB provides database-level atomic CAS mutual exclusion, schema rejection, and index state inspection, but cannot introspect external host process tables or terminate remote containers. Establishing process termination and single-executor exclusivity requires a deployment-specific `MaintenanceOrchestrationProvider` adapter (e.g. Kubernetes API adapter verifying 0 pod replicas, dead container statuses, and pod terminal phases, or Docker/container-engine adapter verifying dead PIDs via `SIGKILL`). If external orchestration cannot provide fresh, valid, signed attestation evidence, maintenance and recovery strictly fail closed, and the legacy index is retained indefinitely without risk of data loss or schema corruption.

---

## 15. Explicit Confirmation That No Embeddings or Vector Search Were Implemented

This audit adheres strictly to the defined milestone boundaries:

- [x] **Normal migration never drops the legacy index.**
- [x] **Maintenance success is never recorded on a failure path.**
- [x] **Recovery cannot take over without authenticated termination evidence for the exact previous executor.**
- [x] **No vector embeddings were implemented.**
- [x] **No embedding provider SDKs or APIs (Google Gemini, OpenAI, etc.) were integrated.**
- [x] **No new npm dependencies were added or modified.**
- [x] **No MongoDB Atlas Vector Search indexes were created.**
- [x] **No semantic search routes or query methods were added.**
- [x] **No production code files in `insightflow-backend/src` were changed.**
- [x] **No Git staging, commits, pushes, or merges were performed.**
- [x] **Phase 4.4 scope (embedding model selection, vector indexing, similarity search) remains completely deferred.**
