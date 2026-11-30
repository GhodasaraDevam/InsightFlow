# InsightFlow Backend API Integration Guide

> **Target Audience:** Frontend Engineers (React, TypeScript)
> **API Version:** `v1`
> **Base URL:** `http://localhost:5000/api/v1`
> **Backend Architecture:** Local Zero-Cost RAG (Ollama + Local Vector/BM25 + MongoDB)
> **Last Updated:** 2026-11-28

---

## Table of Contents

1. [Local Backend Setup](#1-local-backend-setup)
2. [Base URL & Protocol Conventions](#2-base-url--protocol-conventions)
3. [Environment Requirements (Without Secrets)](#3-environment-requirements-without-secrets)
4. [Authentication Workflow & Session Management](#4-authentication-workflow--session-management)
5. [CORS, Cookie, and CSRF Requirements](#5-cors-cookie-and-csrf-requirements)
6. [Concise Endpoint Inventory Table](#6-concise-endpoint-inventory-table)
7. [Detailed Endpoints: Requests & Responses](#7-detailed-endpoints-requests--responses)
   - [Authentication & User Endpoints](#authentication--user-endpoints)
   - [Documents Endpoints](#documents-endpoints)
   - [Search & Retrieval Endpoints](#search--retrieval-endpoints)
   - [Grounded Answer Generation](#grounded-answer-generation)
   - [Conversations & Message Endpoints](#conversations--message-endpoints)
   - [System & Health Endpoints](#system--health-endpoints)
8. [Document Upload & Processing Lifecycle](#8-document-upload--processing-lifecycle)
9. [Server-Sent Events (SSE) Streaming Guide](#9-server-sent-events-sse-streaming-guide)
10. [Error Handling & Status Code Reference](#10-error-handling--status-code-reference)
11. [Pagination & Filtering Specification](#11-pagination--filtering-specification)
12. [Frontend Architecture & Integration Recipes](#12-frontend-architecture--integration-recipes)
13. [Known Limitations & Unsupported Behavior](#13-known-limitations--unsupported-behavior)

---

## 1. Local Backend Setup

### Prerequisites
- **Node.js:** `>= 20.0.0`
- **MongoDB:** `mongodb://127.0.0.1:27017` (Local Community Server or Docker)
- **Ollama:** Running on `http://127.0.0.1:11434` with downloaded models:
  ```bash
  ollama pull nomic-embed-text
  ollama pull gemma3:4b
  ```

### Running the Backend
From `/Users/Devam/InsightFlow/insightflow-backend`:
```bash
# 1. Install dependencies
npm install

# 2. Start the API server in development mode (runs on port 5000)
npm run dev

# 3. In a separate terminal, start the document processing worker
npm run dev:worker
```

The API server will listen on `http://localhost:5000`.

---

## 2. Base URL & Protocol Conventions

All backend endpoints are prefixed with `/api/v1`:

```
http://localhost:5000/api/v1
```

### Standard Response Envelope
All successful JSON responses follow this consistent structure:
```json
{
  "success": true,
  "message": "Descriptive human-readable success message",
  "data": { }
}
```

### Standard Error Envelope
All error responses follow this consistent structure:
```json
{
  "success": false,
  "message": "Descriptive error message",
  "errors": [
    {
      "field": "email",
      "message": "Please provide a valid email address"
    }
  ]
}
```

### Data Serialization Guarantees
- **IDs:** Primary keys are returned as hexadecimal string `id` properties (e.g. `"672ce3467c9c0b1e428df101"`), never raw MongoDB `_id` objects.
- **Dates:** Dates are serialized as standard ISO-8601 UTC strings (e.g. `"2026-11-28T10:00:00.000Z"`).
- **Security Sanitization:** Sensitive internal fields (`passwordHash`, `tokenVersion`, `storageKey`, `storagePath`, `activeTurn.lockedBy`, provider secrets) are never leaked to the client.

---

## 3. Environment Requirements (Without Secrets)

The React frontend requires these basic environment settings (e.g. in `.env` or Vite `.env.local`):

| Variable | Recommended Value | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | `http://localhost:5000/api/v1` | Base URL for all backend REST and SSE endpoints |
| `VITE_FRONTEND_URL` | `http://localhost:5173` | Local origin (must match backend `FRONTEND_URL`) |

The backend environment defaults to:
- `PORT=5000`
- `FRONTEND_URL=http://localhost:5173`
- `STORAGE_PROVIDER=local` (or `cloudinary`)
- `LOCAL_STORAGE_PATH=./storage/documents`
- `OLLAMA_BASE_URL=http://127.0.0.1:11434`
- `EMBEDDING_PROVIDER=ollama`
- `EMBEDDING_MODEL=nomic-embed-text`
- `LLM_PROVIDER=ollama`
- `LLM_MODEL=gemma3:4b`
- `COOKIE_SECURE=false` (In production environments, backend startup validation strictly requires `COOKIE_SECURE=true`; startup fails if `COOKIE_SECURE=false` when `NODE_ENV=production`)
- `COOKIE_SAME_SITE=lax`

---

## 4. Authentication Workflow & Session Management

InsightFlow implements a secure **in-memory access token + HttpOnly refresh token cookie** pattern:

```
[Browser]                                               [Backend]
   |                                                        |
   |-- 1. POST /api/v1/auth/login ------------------------->| (Validates credentials)
   |<-- Returns { accessToken } + Sets refreshToken Cookie -| (HttpOnly, Path=/api/v1/auth)
   |                                                        |
   |-- 2. GET /api/v1/documents (Bearer accessToken) ------>| (Authenticated request)
   |<-- Returns Document List ------------------------------|
   |                                                        |
   |   [Access token expires after ~15 minutes]             |
   |                                                        |
   |-- 3. GET /api/v1/documents (Expired token) ----------->|
   |<-- Returns 401 Unauthorized ---------------------------|
   |                                                        |
   |-- 4. POST /api/v1/auth/refresh (Sends cookie) -------->| (Rotates token family)
   |<-- Returns { new accessToken } + Sets new Cookie ------|
   |                                                        |
   |-- 5. Retries GET /api/v1/documents (New token) ------->|
   |<-- Returns Document List ------------------------------|
```

### Critical Rules for Frontend Storage
1. **Access Token:**
   - Lifetime: ~15 minutes.
   - Storage: **In-Memory ONLY** (e.g., React Context, Zustand store, Redux, or Vue Pinia).
   - **NEVER** save the access token to `localStorage`, `sessionStorage`, or JavaScript-accessible document cookies (prevents token theft via XSS).
2. **Refresh Token:**
   - Lifetime: 7 days.
   - Storage: Handled entirely by the browser via an `HttpOnly`, `SameSite: Lax` cookie named `refreshToken`.
   - Path Scope: Scoped exclusively to `/api/v1/auth` (the browser only transmits it when calling `/api/v1/auth/*` endpoints).
3. **Session Revocation:**
   - Calling `POST /api/v1/auth/logout` revokes the specific session and clears the refresh cookie.
   - Calling `POST /api/v1/auth/logout-all` revokes all active user sessions across all devices.
   - Changing password automatically revokes all existing sessions.

---

## 5. CORS, Cookie, and CSRF Requirements

### Cross-Origin Request Configuration
The backend CORS policy is preconfigured for the frontend:
- **Allowed Origin:** `http://localhost:5173` (configured via `FRONTEND_URL`)
- **Credentials:** `true` (MANDATORY: allows receiving and sending cookies)
- **Allowed Methods:** `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`
- **Allowed Headers:**
  - `Content-Type`
  - `Authorization`
  - `X-Requested-With`
  - `X-InsightFlow-Client`
  - `X-Request-Id`
  - `Accept`
  - `Cache-Control`
  - `Last-Event-ID`

### Cookie Policy & Cross-Site Deployment Implications

The backend sets the `refreshToken` cookie with the following security attributes:
```http
Set-Cookie: refreshToken=<jwt>; Path=/api/v1/auth; HttpOnly; SameSite=Lax
```

#### Production Validation Gate
- In production (`NODE_ENV=production`), server configuration validation strictly enforces `COOKIE_SECURE=true`.
- The server **fails startup immediately** if `COOKIE_SECURE=false` is configured in production. Operators must explicitly ensure HTTPS/TLS is configured and `COOKIE_SECURE=true` is enabled.

#### SameSite=Lax Behavior & Deployment Architectures
- The default configuration uses `COOKIE_SAME_SITE=lax`. Under standard browser security models, **`SameSite=Lax` cookies are NEVER sent on cross-site AJAX / Fetch / XHR requests** across different registrable domains.
- **Same-Site Subdomain Architecture (Recommended):**
  - When frontend and API are hosted as subdomains of the same registrable domain (e.g., frontend at `https://app.insightflow.com` and API at `https://api.insightflow.com`), requests between them are **same-site**.
  - In this setup, the browser sends credentialed requests (`credentials: "include"`) to the API host using the existing `SameSite=Lax` policy, provided CORS is configured with `credentials: true` and the matching `FRONTEND_URL`.
  - Setting a shared cookie domain is **not mandatory**; by default, host-scoped cookies attached to the API host work cleanly for same-site subdomains. The optional `COOKIE_DOMAIN` environment variable (e.g., `COOKIE_DOMAIN=.insightflow.com`) is genuinely supported in the backend schema if domain-wide scoping is desired.
- **Cross-Site Deployments (Different Registrable Domains):**
  - If your frontend application and backend API are hosted on different registrable domains (e.g., frontend at `https://app.corporate.com` and backend at `https://api.cloudprovider.net`), **cross-site refresh cookies will NOT work with current defaults**. The browser will block the `refreshToken` cookie on `POST /api/v1/auth/refresh`.
  - Supporting cross-site deployments requires explicitly configuring `COOKIE_SAME_SITE=none` and `COOKIE_SECURE=true` in the backend environment.
- **Reverse Proxy / Unified Origin:**
  - Route `/api/v1` through a reverse proxy (e.g., Next.js rewrite or NGINX path proxy `https://app.insightflow.com/api/v1` -> backend), keeping all communication strictly same-origin.

### Required HTTP Client Settings
Your frontend HTTP client (Axios, Fetch, Ky) **must** enable credentials and include an anti-CSRF identifier:

```typescript
import axios from "axios";

export const apiClient = axios.create({
  baseURL: "http://localhost:5000/api/v1",
  withCredentials: true, // MANDATORY: transmits HttpOnly refresh cookies
  headers: {
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest", // Satisfies anti-CSRF check
  },
});
```

For `fetch()` requests:
```typescript
fetch("http://localhost:5000/api/v1/auth/refresh", {
  method: "POST",
  credentials: "include", // MANDATORY
  headers: {
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
  },
});
```

---

## 6. Concise Endpoint Inventory Table

| Method | Endpoint Path | Auth Required | Purpose | Rate Limit |
|---|---|---|---|---|
| `POST` | `/api/v1/auth/register` | None | Register new user account | 10 req / 15 min |
| `POST` | `/api/v1/auth/login` | None | Authenticate credentials & set refresh cookie | 10 req / 15 min |
| `POST` | `/api/v1/auth/refresh` | Cookie (`refreshToken`) | Silent token refresh & cookie rotation | 30 req / 15 min |
| `POST` | `/api/v1/auth/logout` | Bearer Token | Revoke current session & clear cookie | None |
| `POST` | `/api/v1/auth/logout-all` | Bearer Token | Revoke all sessions across devices | None |
| `GET` | `/api/v1/auth/me` | Bearer Token | Alias for `/users/me` profile retrieval | None |
| `GET` | `/api/v1/users/me` | Bearer Token | Get current authenticated user profile | None |
| `PATCH` | `/api/v1/users/me` | Bearer Token | Update user profile fields | None |
| `POST` | `/api/v1/users/change-password` | Bearer Token | Change password & invalidate other sessions | None |
| `PATCH` | `/api/v1/users/me/password` | Bearer Token | Alias for password change | None |
| `POST` | `/api/v1/documents/upload` | Bearer Token | Upload PDF or DOCX file | 20 req / 15 min |
| `GET` | `/api/v1/documents` | Bearer Token | List paginated documents for current user | None |
| `GET` | `/api/v1/documents/:id` | Bearer Token | Get document details and processing status | None |
| `GET` | `/api/v1/documents/:id/download` | Bearer Token | Download document (stream or signed URL) | None |
| `DELETE` | `/api/v1/documents/:id` | Bearer Token | Soft-delete document & remove stored asset | None |
| `POST` | `/api/v1/search` | Bearer Token | Vector or hybrid chunk retrieval with scores | None |
| `POST` | `/api/v1/search/semantic` | Bearer Token | Backward-compatible alias for `/search` | None |
| `POST` | `/api/v1/answers` | Bearer Token | Grounded single-turn answer with citations | None |
| `POST` | `/api/v1/conversations` | Bearer Token | Create new conversation | None |
| `GET` | `/api/v1/conversations` | Bearer Token | List paginated user conversations | None |
| `GET` | `/api/v1/conversations/:conversationId` | Bearer Token | Get conversation details by ID | None |
| `PATCH` | `/api/v1/conversations/:conversationId` | Bearer Token | Update conversation title, status, or docs | None |
| `DELETE` | `/api/v1/conversations/:conversationId` | Bearer Token | Archive/delete conversation | None |
| `GET` | `/api/v1/conversations/:conversationId/messages` | Bearer Token | List paginated messages with citations | None |
| `POST` | `/api/v1/conversations/:conversationId/messages` | Bearer Token | Post message & get grounded JSON answer | None |
| `POST` | `/api/v1/conversations/:conversationId/messages/stream` | Bearer Token | Post message & stream answer via SSE | None |
| `GET` | `/api/v1/health` | None | System liveness probe | None |
| `GET` | `/api/v1/ready` | None | System database readiness probe | None |

---

## 7. Detailed Endpoints: Requests & Responses

### Authentication & User Endpoints

#### 1. Register (`POST /api/v1/auth/register`)
- **Body:**
  ```json
  {
    "fullName": "Jane Doe",
    "email": "jane@example.com",
    "password": "StrongPassword123!"
  }
  ```
- **Validation Rules:**
  - `fullName`: 1–200 characters, trimmed.
  - `email`: Valid email format, lowercase.
  - `password`: 8–128 characters, at least 1 uppercase, 1 lowercase, 1 number, and 1 special character.
- **Response (201 Created):**
  ```json
  {
    "success": true,
    "message": "User registered successfully",
    "data": {
      "user": {
        "id": "672ce3467c9c0b1e428df101",
        "fullName": "Jane Doe",
        "email": "jane@example.com",
        "role": "user",
        "accountStatus": "active",
        "isEmailVerified": false,
        "preferences": {},
        "createdAt": "2026-11-28T10:00:00.000Z"
      }
    }
  }
  ```

#### 2. Login (`POST /api/v1/auth/login`)
- **Body:**
  ```json
  {
    "email": "jane@example.com",
    "password": "StrongPassword123!"
  }
  ```
- **Set-Cookie Header:**
  `refreshToken=<jwt>; Path=/api/v1/auth; HttpOnly; SameSite=Lax`
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Login successful",
    "data": {
      "user": {
        "id": "672ce3467c9c0b1e428df101",
        "fullName": "Jane Doe",
        "email": "jane@example.com",
        "role": "user",
        "accountStatus": "active",
        "isEmailVerified": false,
        "preferences": {},
        "createdAt": "2026-11-28T10:00:00.000Z",
        "lastLoginAt": "2026-11-28T10:05:00.000Z"
      },
      "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
    }
  }
  ```

#### 3. Refresh Token (`POST /api/v1/auth/refresh`)
- **Headers:** `Content-Type: application/json`, `X-Requested-With: XMLHttpRequest`
- **Cookies Sent:** Browser automatically sends `refreshToken` cookie.
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Token refreshed successfully",
    "data": {
      "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.new..."
    }
  }
  ```

#### 4. Get Current User Profile (`GET /api/v1/users/me` or `GET /api/v1/auth/me`)
- **Headers:** `Authorization: Bearer <accessToken>`
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Profile retrieved successfully",
    "data": {
      "id": "672ce3467c9c0b1e428df101",
      "fullName": "Jane Doe",
      "email": "jane@example.com",
      "role": "user",
      "accountStatus": "active",
      "isEmailVerified": false,
      "preferences": {
        "theme": "system",
        "language": "en",
        "notificationsEnabled": true
      },
      "createdAt": "2026-11-28T10:00:00.000Z",
      "lastLoginAt": "2026-11-28T10:05:00.000Z"
    }
  }
  ```

#### 5. Update Profile (`PATCH /api/v1/users/me`)
- **Body:**
  ```json
  {
    "fullName": "Jane Smith",
    "preferences": {
      "theme": "dark",
      "language": "en",
      "notificationsEnabled": false
    }
  }
  ```
- **Response (200 OK):** Returns updated user profile.

---

### Documents Endpoints

#### 1. Upload Document (`POST /api/v1/documents/upload`)
- **Headers:** `Authorization: Bearer <accessToken>`, `Content-Type: multipart/form-data`
- **Form Data Field:** `file` (single `.pdf` or `.docx` file only, max 5 MB by default).
- **Response (201 Created):**
  ```json
  {
    "success": true,
    "message": "Document uploaded successfully",
    "data": {
      "document": {
        "id": "672ce3467c9c0b1e428df202",
        "originalName": "annual-report-2026.pdf",
        "displayName": "annual-report-2026.pdf",
        "mimeType": "application/pdf",
        "extension": ".pdf",
        "fileSize": 2048576,
        "storageProvider": "local",
        "checksum": "d5a8...3b1f",
        "processingStatus": "queued",
        "createdAt": "2026-11-28T10:10:00.000Z",
        "updatedAt": "2026-11-28T10:10:00.000Z"
      }
    }
  }
  ```

#### 2. List Documents (`GET /api/v1/documents`)
- **Query Parameters:**
  - `page`: default `1`
  - `limit`: default `10` (max `100`)
  - `status`: optional (`"uploaded"`, `"queued"`, `"processing"`, `"completed"`, `"failed"`)
  - `sortBy`: `"createdAt"` (default), `"updatedAt"`, `"originalName"`, `"fileSize"`
  - `sortOrder`: `"desc"` (default) or `"asc"`
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Documents retrieved successfully",
    "data": {
      "documents": [
        {
          "id": "672ce3467c9c0b1e428df202",
          "originalName": "annual-report-2026.pdf",
          "displayName": "annual-report-2026.pdf",
          "mimeType": "application/pdf",
          "extension": ".pdf",
          "fileSize": 2048576,
          "storageProvider": "local",
          "checksum": "d5a8...3b1f",
          "processingStatus": "completed",
          "pageCount": 12,
          "wordCount": 4200,
          "characterCount": 26500,
          "createdAt": "2026-11-28T10:10:00.000Z",
          "updatedAt": "2026-11-28T10:12:00.000Z"
        }
      ],
      "pagination": {
        "page": 1,
        "limit": 10,
        "totalDocuments": 1,
        "totalPages": 1,
        "hasNextPage": false,
        "hasPrevPage": false
      }
    }
  }
  ```

#### 3. Get Document Details (`GET /api/v1/documents/:id`)
- **Response (200 OK):** Returns single `SafeDocumentResponse` object in `data.document`.
- **Note on Status Tracking:** Inspect `processingStatus`. When `"failed"`, `processingError` contains the failure explanation.

#### 4. Download Document (`GET /api/v1/documents/:id/download`)
- **Local Storage Provider:** The response streams the binary file directly with headers:
  - `Content-Type: application/pdf` (or docx mime)
  - `Content-Disposition: attachment; filename="annual-report-2026.pdf"`
  - `Content-Length: <size>`
- **Cloudinary Provider:** Returns a temporary signed download URL:
  ```json
  {
    "success": true,
    "message": "Temporary download URL generated successfully",
    "data": {
      "downloadUrl": "https://res.cloudinary.com/...",
      "expiresAt": "2026-11-28T11:15:00.000Z",
      "expiresInSeconds": 300
    }
  }
  ```

#### 5. Delete Document (`DELETE /api/v1/documents/:id`)
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Document deleted successfully",
    "data": {
      "id": "672ce3467c9c0b1e428df202",
      "isDeleted": true
    }
  }
  ```

---

### Search & Retrieval Endpoints

#### Execute Search (`POST /api/v1/search` or `POST /api/v1/search/semantic`)
- **Body Schema:**
  ```json
  {
    "query": "What is our customer retention rate in Q3?",
    "documentIds": ["672ce3467c9c0b1e428df202"],
    "topK": 5,
    "mode": "hybrid",
    "rerank": true
  }
  ```
- **Parameter Options:**
  - `query`: string (1 to 2000 characters).
  - `documentIds`: optional array of 24-hex ObjectId strings (max 50).
  - `topK`: integer (1 to 50, default 10).
  - `mode`: `"vector"` or `"hybrid"` (default `"vector"`).
  - `minScore`: float `[0.0, 1.0]`. **ONLY allowed when `mode="vector"`**. Rejected with HTTP 400 when `mode="hybrid"` because Reciprocal Rank Fusion (RRF) operates on ranks, not cosine similarities.
  - `rerank`: boolean (default `false`). Applies candidate reranking.
    - **Local Zero-Cost Configuration:** Reranking uses a deterministic lexical and phrase-overlap heuristic (`RERANKER_PROVIDER=mock`). It is **not** a neural cross-encoder and makes **zero external API calls** to Cohere or paid cloud services.
    - **Cloud Deployment:** External neural cross-encoder reranking is available when configured with `RERANKER_PROVIDER=cohere` and a valid `COHERE_API_KEY`.
    - **API Consistency:** The request parameter (`rerank: boolean`) and response structure remain identical regardless of the underlying provider.
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Hybrid search with reranking completed successfully",
    "data": {
      "query": "What is our customer retention rate in Q3?",
      "results": [
        {
          "chunkId": "672ce3467c9c0b1e428df303",
          "documentId": "672ce3467c9c0b1e428df202",
          "documentName": "annual-report-2026.pdf",
          "chunkIndex": 3,
          "text": "In the third quarter, customer retention reached an all-time high of 94.2%...",
          "pageStart": 4,
          "pageEnd": 4,
          "section": "Customer Metrics",
          "heading": "Q3 Retention",
          "score": 0.032,
          "rerankScore": 0.941,
          "rerankRank": 1,
          "rankingMethod": "rerank"
        }
      ],
      "total": 1
    }
  }
  ```

---

### Grounded Answer Generation

#### Generate Grounded Answer (`POST /api/v1/answers`)
- **Body:**
  ```json
  {
    "query": "What was the Q3 customer retention rate?",
    "documentIds": ["672ce3467c9c0b1e428df202"],
    "topK": 5,
    "mode": "hybrid",
    "rerank": true
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Answer generated successfully",
    "data": {
      "answer": "According to the annual report, customer retention reached 94.2% in Q3 [S1].",
      "insufficientEvidence": false,
      "citations": [
        {
          "sourceId": "S1",
          "documentId": "672ce3467c9c0b1e428df202",
          "documentName": "annual-report-2026.pdf",
          "chunkId": "672ce3467c9c0b1e428df303",
          "pageStart": 4,
          "pageEnd": 4,
          "section": "Customer Metrics",
          "heading": "Q3 Retention",
          "snippet": "In the third quarter, customer retention reached an all-time high of 94.2%..."
        }
      ],
      "retrieval": {
        "retrievedChunks": 5,
        "usedChunks": 1
      },
      "model": "gemma3:4b",
      "tokenUsage": {
        "promptTokens": 540,
        "completionTokens": 32,
        "totalTokens": 572
      }
    }
  }
  ```

---

### Conversations & Message Endpoints

#### 1. Create Conversation (`POST /api/v1/conversations`)
- **Body:**
  ```json
  {
    "title": "Q3 Financials Review",
    "description": "Discussion on Q3 metrics and earnings",
    "documentIds": ["672ce3467c9c0b1e428df202"]
  }
  ```
- **Response (201 Created):**
  ```json
  {
    "success": true,
    "message": "Conversation created successfully",
    "data": {
      "conversation": {
        "id": "672ce3467c9c0b1e428df404",
        "title": "Q3 Financials Review",
        "description": "Discussion on Q3 metrics and earnings",
        "documentIds": ["672ce3467c9c0b1e428df202"],
        "status": "active",
        "messageCount": 0,
        "createdAt": "2026-11-28T10:30:00.000Z",
        "updatedAt": "2026-11-28T10:30:00.000Z"
      }
    }
  }
  ```

#### 2. List Conversations (`GET /api/v1/conversations`)
- **Query Parameters:** `page=1`, `limit=20`, `status=active` (or `archived`).
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Conversations retrieved successfully",
    "data": {
      "conversations": [
        {
          "id": "672ce3467c9c0b1e428df404",
          "title": "Q3 Financials Review",
          "status": "active",
          "messageCount": 2,
          "lastMessageAt": "2026-11-28T10:35:00.000Z",
          "createdAt": "2026-11-28T10:30:00.000Z",
          "updatedAt": "2026-11-28T10:35:00.000Z"
        }
      ],
      "pagination": {
        "page": 1,
        "limit": 20,
        "totalConversations": 1,
        "totalPages": 1,
        "hasNextPage": false,
        "hasPrevPage": false
      }
    }
  }
  ```

#### 3. List Messages (`GET /api/v1/conversations/:conversationId/messages`)
- **Query Parameters:** `page=1`, `limit=50`, `sortOrder=asc` (or `desc`).
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Messages retrieved successfully",
    "data": {
      "messages": [
        {
          "id": "672ce3467c9c0b1e428df505",
          "conversationId": "672ce3467c9c0b1e428df404",
          "role": "user",
          "content": "What was our retention rate?",
          "sequence": 1,
          "status": "completed",
          "createdAt": "2026-11-28T10:34:00.000Z"
        },
        {
          "id": "672ce3467c9c0b1e428df506",
          "conversationId": "672ce3467c9c0b1e428df404",
          "role": "assistant",
          "content": "Customer retention was 94.2% [S1].",
          "sequence": 2,
          "citations": [
            {
              "sourceId": "S1",
              "documentId": "672ce3467c9c0b1e428df202",
              "chunkId": "672ce3467c9c0b1e428df303",
              "documentName": "annual-report-2026.pdf",
              "snippet": "In the third quarter, customer retention reached an all-time high of 94.2%...",
              "pageStart": 4,
              "pageEnd": 4
            }
          ],
          "model": "gemma3:4b",
          "status": "completed",
          "createdAt": "2026-11-28T10:35:00.000Z"
        }
      ],
      "pagination": {
        "page": 1,
        "limit": 50,
        "totalMessages": 2,
        "totalPages": 1,
        "hasNextPage": false,
        "hasPrevPage": false
      }
    }
  }
  ```

#### 4. Post Message (Non-Streaming) (`POST /api/v1/conversations/:conversationId/messages`)
- **Body:**
  ```json
  {
    "content": "Can you summarize the executive highlights?",
    "documentIds": ["672ce3467c9c0b1e428df202"],
    "requestId": "optional-client-idempotency-key"
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Message processed successfully",
    "data": {
      "userMessage": { "id": "...", "role": "user", "content": "..." },
      "assistantMessage": { "id": "...", "role": "assistant", "content": "..." },
      "answer": "Executive highlights include...",
      "citations": [ ... ],
      "insufficientEvidence": false,
      "rewrittenQuery": "Can you summarize executive highlights from annual report?",
      "rewriteApplied": true,
      "retrieval": { "retrievedChunks": 5, "usedChunks": 3 }
    }
  }
  ```

#### 5. Delete Conversation (`DELETE /api/v1/conversations/:conversationId`)
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "message": "Conversation deleted successfully",
    "data": {
      "id": "672ce3467c9c0b1e428df404",
      "status": "archived"
    }
  }
  ```

---

### System & Health Endpoints

#### 1. Liveness Probe (`GET /api/v1/health`)
- **Purpose:** Quick probe confirming the Express process is active.
- **Response (200 OK):**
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

#### 2. Readiness Probe (`GET /api/v1/ready`)
- **Purpose:** Checks database connection and executes a bounded MongoDB ping.
- **Response when Ready (200 OK):**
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
- **Response when Not Ready (503 Service Unavailable):**
  ```json
  {
    "success": false,
    "message": "InsightFlow backend is not ready: database is not connected",
    "data": {
      "application": "InsightFlow",
      "status": "not_ready",
      "database": "disconnected"
    }
  }
  ```

---

## 8. Document Upload & Processing Lifecycle

InsightFlow follows an asynchronous document ingestion lifecycle:

```
[Upload PDF/DOCX]
       │
       ▼
[Validate Magic Bytes & Filename] ──(Invalid)──► Return 400 Bad Request
       │
       ▼ (Valid)
[Store File: Local Storage or Cloudinary]
       │
       ▼
[Save Metadata to Mongo (Status: 'uploaded')]
       │
       ▼
[Enqueue Full Processing Job (Status: 'queued')]
       │
       ▼ (Worker process runs asynchronously)
[Worker Leases Job & Updates Status: 'processing']
       │
   ┌───┴───────────────────────────────┐
   │ 1. Extract text & page boundaries │ (Status: 'extracting')
   │ 2. Deterministic chunking         │ (Status: 'chunking')
   │ 3. Generate embeddings (Ollama)   │ (Status: 'embedding')
   └───┬───────────────────────────────┘
       │
       ├──► Success: Status = 'completed' (Document ready for RAG)
       │
       └──► Failure: Status = 'failed' (Records `processingError`)
```

### Document Status Reference
- `"uploaded"`: File saved in storage, queued for processing.
- `"queued"`: Ingestion job placed on processing queue.
- `"processing"`: Worker has leased the job.
- `"extracting"`: Extracting text, headings, and page boundaries from PDF/DOCX.
- `"chunking"`: Splitting content into context-aware chunks with preserved offsets.
- `"embedding"`: Embedding chunks with local embedding model (`nomic-embed-text`).
- `"completed"`: Fully processed and available for vector & hybrid search.
- `"failed"`: Processing failed; see `processingError` field for cause.

### Frontend Polling Guidance
- Poll `GET /api/v1/documents/:id` every 2–3 seconds while status is not `"completed"` or `"failed"`.
- Once `"completed"`, enable search or document attachment in the UI.

---

## 9. Server-Sent Events (SSE) Streaming Guide

Streaming message generation provides real-time response rendering in chat interfaces.

### Request Specification
- **URL:** `POST http://localhost:5000/api/v1/conversations/:conversationId/messages/stream`
- **Method:** `POST`
- **Headers:**
  ```http
  Authorization: Bearer <accessToken>
  Content-Type: application/json
  Accept: text/event-stream
  Cache-Control: no-cache
  ```
- **Body:**
  ```json
  {
    "content": "Can you summarize the key findings?",
    "documentIds": ["672ce3467c9c0b1e428df202"],
    "requestId": "client-req-001"
  }
  ```

### Standard SSE Event Sequence

```
event: start
data: {"conversationId":"...","userMessageId":"...","assistantMessageId":"..."}

event: metadata
data: {"rewrittenQuery":"...","rewriteApplied":true,"insufficientEvidence":false,"retrieval":{"retrievedChunks":5,"usedChunks":2}}

event: delta
data: {"delta":"Based on "}

event: delta
data: {"delta":"the financial records..."}

event: citation
data: {"citation":{"sourceId":"S1","documentId":"...","documentName":"...","chunkId":"...","snippet":"...","pageStart":4,"pageEnd":4}}

event: completed
data: {"assistantMessageId":"...","content":"Full generated text...","citations":[...],"insufficientEvidence":false,"model":"gemma3:4b","processingTime":350}
```

### Event Payload Definitions

| Event Name | Purpose | Payload Shape |
|---|---|---|
| `start` | Emitted immediately when turn lock is acquired | `{ conversationId: string, userMessageId: string, assistantMessageId?: string, requestId?: string }` |
| `metadata` | Emitted once retrieval and query rewriting complete | `{ rewrittenQuery: string, rewriteApplied: boolean, insufficientEvidence: boolean, retrieval: { retrievedChunks: number, usedChunks: number } }` |
| `delta` | Emitted for each chunk of tokens generated by LLM | `{ delta: string }` |
| `citation` | Emitted for each verified citation extracted from context | `{ citation: ValidatedCitation }` |
| `completed` | Emitted when assistant message is finalized and saved | `{ assistantMessageId: string, content: string, citations: ValidatedCitation[], insufficientEvidence: boolean, model?: string, tokenUsage?: object, processingTime?: number }` |
| `error` | Emitted if streaming fails after connection open | `{ code: string, message: string, retryable: boolean }` |
| `heartbeat`| Periodic keep-alive pulse (every 15s) | `{ timestamp: number }` |

### Error Codes in SSE
- `"CONVERSATION_LOCKED"`: Another message turn is currently generating in this conversation (HTTP 409). Retryable after brief pause.
- `"RATE_LIMIT_EXCEEDED"`: Too many generation requests (HTTP 429).
- `"INTERNAL_ERROR"`: Upstream generation or retrieval failure.

### Robust React Fetch Streaming Implementation Example
Standard browser `EventSource` **does NOT support POST requests or custom headers**. Use the Fetch API with `ReadableStream`. The implementation below correctly handles:
1. Arbitrary network chunk boundaries across reads.
2. Both LF (`\n\n`) and CRLF (`\r\n\r\n`) event delimiters.
3. Multiple `data:` lines per event joined by newlines according to the SSE standard.
4. Final decoder flush when the stream ends.
5. Explicit event dispatching for `start`, `metadata`, `delta`, `citation`, `completed`, `heartbeat`, and `error`.
6. Client-side `AbortSignal` cancellation with reader cleanup.

```typescript
export interface SSEEventCallbacks {
  onStart?: (data: { conversationId: string; userMessageId: string; assistantMessageId?: string; requestId?: string }) => void;
  onMetadata?: (data: { rewrittenQuery: string; rewriteApplied: boolean; insufficientEvidence: boolean; retrieval: { retrievedChunks: number; usedChunks: number } }) => void;
  onDelta?: (delta: string) => void;
  onCitation?: (citation: any) => void;
  onCompleted?: (data: { assistantMessageId: string; content: string; citations: any[]; insufficientEvidence: boolean; model?: string; processingTime?: number }) => void;
  onError?: (err: { code: string; message: string; retryable: boolean }) => void;
  onHeartbeat?: (data: { timestamp: number }) => void;
}

export async function streamConversationMessage(
  conversationId: string,
  content: string,
  accessToken: string,
  callbacks: SSEEventCallbacks,
  abortSignal?: AbortSignal
): Promise<void> {
  const response = await fetch(
    `http://localhost:5000/api/v1/conversations/${conversationId}/messages/stream`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({ content }),
      signal: abortSignal,
    }
  );

  if (!response.ok) {
    const errorJson = await response.json().catch(() => ({}));
    throw new Error(errorJson.message || `Failed to start streaming (HTTP ${response.status})`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("No readable stream body available");

  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatchEventBlock = (block: string) => {
    if (!block.trim()) return;

    // Split event block into individual lines (supporting both LF and CRLF)
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of lines) {
      // Ignore empty lines and SSE comments
      if (!line || line.startsWith(":")) continue;

      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        // SSE spec: strip single leading space after ':' if present; preserve trailing whitespace
        const dataPart = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataLines.push(dataPart);
      }
    }

    if (dataLines.length === 0) return;

    // Join multiple data lines with newline as per SSE specification
    const rawData = dataLines.join("\n");
    let parsed: any;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parsed = rawData;
    }

    switch (eventName) {
      case "start":
        callbacks.onStart?.(parsed);
        break;
      case "metadata":
        callbacks.onMetadata?.(parsed);
        break;
      case "delta":
        callbacks.onDelta?.(parsed.delta ?? "");
        break;
      case "citation":
        callbacks.onCitation?.(parsed.citation);
        break;
      case "completed":
        callbacks.onCompleted?.(parsed);
        break;
      case "heartbeat":
        callbacks.onHeartbeat?.(parsed);
        break;
      case "error":
        callbacks.onError?.(parsed);
        break;
      default:
        break;
    }
  };

  try {
    while (true) {
      if (abortSignal?.aborted) {
        await reader.cancel();
        break;
      }

      const { done, value } = await reader.read();

      if (done) {
        // Process final bytes and flush decoder
        buffer += decoder.decode();
        break;
      }

      // Stream decode chunk across network boundaries
      buffer += decoder.decode(value, { stream: true });

      // SSE event blocks are delimited by two consecutive line endings (\n\n or \r\n\r\n)
      let boundaryIndex: number;
      while ((boundaryIndex = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, boundaryIndex);
        const match = buffer.slice(boundaryIndex).match(/^(\r?\n\r?\n)/);
        const matchLen = match ? match[0].length : 2;
        buffer = buffer.slice(boundaryIndex + matchLen);

        dispatchEventBlock(block);
      }
    }

    // Flush any remaining buffered event block on stream termination
    if (buffer.trim()) {
      dispatchEventBlock(buffer);
      buffer = "";
    }
  } catch (err: any) {
    if (abortSignal?.aborted || err?.name === "AbortError") {
      // Graceful client cancellation
      return;
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}
```

### SSE Reconnect Behavior & Failure Recovery

The streaming endpoint is designed for live token delivery during generation. When designing frontend error recovery, keep the following behaviors in mind:

1. **No Token-Level Resumable Streaming:**
   - The backend does **not** support resuming an interrupted stream from the last received delta.
   - Reconnecting does **not** resume streaming from an arbitrary token offset.
   - The server does **not** implement `Last-Event-ID` event replay or resume tokens.

2. **Server-Side Persistence & Turn Lock Release:**
   - The server acquires an atomic turn lock on the conversation before generating.
   - If the client disconnects or aborts the connection, the server catches the premature connection close, stops streaming, and safely releases the turn lock.
   - If generation had already completed or was completing when the connection was lost, the assistant message may already be persisted in MongoDB.

3. **Recommended Recovery Workflow on Interruption:**
   - If the network drops or an error occurs during streaming:
     1. **Do not immediately re-invoke the streaming endpoint.** An immediate re-invocation can hit an HTTP 409 (`CONVERSATION_LOCKED`) if the server is still finalizing the turn lock.
     2. **Retrieve recent conversation messages:** Execute `GET /api/v1/conversations/:conversationId/messages?limit=10&sortOrder=desc`.
     3. **Inspect the latest assistant message:**
        - If an assistant message corresponding to the user query is present with `status: "completed"`, render the persisted message in the UI directly.
        - If the assistant message exists with `status: "failed"` or is absent, the generation turn was interrupted or failed.
     4. **Allow user retry:** Display a clear error notification and allow the user to resubmit the prompt cleanly.
```

---

## 10. Error Handling & Status Code Reference

### Standard HTTP Status Codes

| Code | Meaning | Typical Occurrence |
|---|---|---|
| `200` | OK | Successful GET, PATCH, DELETE, or non-resource POST |
| `201` | Created | Resource created (`/auth/register`, `/documents/upload`, `/conversations`) |
| `400` | Bad Request | Validation failed, malformed JSON, empty file, unsupported extension |
| `401` | Unauthorized | Missing or expired token, revoked session, account deactivated |
| `403` | Forbidden | CSRF check failed, account suspended, accessing another user's resource |
| `404` | Not Found | Resource not found (document, conversation, user), unknown route |
| `409` | Conflict | Duplicate email address, concurrent active turn on conversation |
| `422` | Unprocessable Entity | Citation hallucination or evidence validation failure |
| `429` | Too Many Requests | Rate limit exceeded on authentication or uploads |
| `500` | Internal Server Error | Unhandled server error |
| `503` | Service Unavailable | Database disconnected during readiness check |

---

## 11. Pagination & Filtering Specification

All paginated endpoints (`/documents`, `/conversations`, `/conversations/:id/messages`) return a uniform `pagination` object:

```json
{
  "pagination": {
    "page": 1,
    "limit": 20,
    "totalDocuments": 45,
    "totalPages": 3,
    "hasNextPage": true,
    "hasPrevPage": false
  }
}
```

### Supported Parameters by Endpoint
- **`GET /documents`:**
  - `page`: Integer $\ge 1$ (default `1`)
  - `limit`: Integer $1 \dots 100$ (default `10`)
  - `status`: One of `"uploaded"`, `"queued"`, `"processing"`, `"completed"`, `"failed"`
  - `sortBy`: One of `"createdAt"`, `"updatedAt"`, `"originalName"`, `"fileSize"` (default `"createdAt"`)
  - `sortOrder`: `"asc"` or `"desc"` (default `"desc"`)
- **`GET /conversations`:**
  - `page`: Integer $\ge 1$ (default `1`)
  - `limit`: Integer $1 \dots 100$ (default `20`)
  - `status`: `"active"` (default) or `"archived"`
- **`GET /conversations/:id/messages`:**
  - `page`: Integer $\ge 1$ (default `1`)
  - `limit`: Integer $1 \dots 100$ (default `50`)
  - `sortOrder`: `"asc"` (default) or `"desc"`

---

## 12. Frontend Architecture & Integration Recipes

### Axios Interceptor for Silent Token Refresh
To handle token expiration seamlessly without logging out the user, configure an Axios response interceptor:

```typescript
import axios from "axios";

let isRefreshing = false;
let failedQueue: Array<{
  resolve: (token: string) => void;
  reject: (error: any) => void;
}> = [];

const processQueue = (error: any, token: string | null = null) => {
  failedQueue.forEach((promise) => {
    if (error) {
      promise.reject(error);
    } else if (token) {
      promise.resolve(token);
    }
  });
  failedQueue = [];
};

export function setupAxiosInterceptors(
  api: typeof axios,
  getAccessToken: () => string | null,
  setAccessToken: (token: string | null) => void,
  onSessionExpired: () => void
) {
  // Request interceptor: attach current in-memory access token
  api.interceptors.request.use((config) => {
    const token = getAccessToken();
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    config.headers["X-Requested-With"] = "XMLHttpRequest";
    return config;
  });

  // Response interceptor: handle 401 and refresh automatically
  api.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config;

      // Skip refresh for auth endpoints to prevent loops
      if (
        originalRequest.url?.includes("/auth/login") ||
        originalRequest.url?.includes("/auth/refresh")
      ) {
        return Promise.reject(error);
      }

      if (error.response?.status === 401 && !originalRequest._retry) {
        if (isRefreshing) {
          return new Promise((resolve, reject) => {
            failedQueue.push({ resolve, reject });
          })
            .then((token) => {
              originalRequest.headers.Authorization = `Bearer ${token}`;
              return api(originalRequest);
            })
            .catch((err) => Promise.reject(err));
        }

        originalRequest._retry = true;
        isRefreshing = true;

        try {
          const refreshRes = await api.post("/auth/refresh");
          const newAccessToken = refreshRes.data.data.accessToken;

          setAccessToken(newAccessToken);
          processQueue(null, newAccessToken);

          originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
          return api(originalRequest);
        } catch (refreshErr) {
          processQueue(refreshErr, null);
          setAccessToken(null);
          onSessionExpired();
          return Promise.reject(refreshErr);
        } finally {
          isRefreshing = false;
        }
      }

      return Promise.reject(error);
    }
  );
}
```

---

## 13. Known Limitations & Unsupported Behavior

When building the frontend, **do not assume or design around** the following unsupported behaviors:

1. **No WebSockets:** Real-time generation uses HTTP Server-Sent Events (`POST .../messages/stream`), not WebSocket connections (`ws://`).
2. **No Standard GET EventSource:** The streaming endpoint is `POST` because it accepts conversation query configurations and filters. Use `fetch()` with `ReadableStream`.
3. **No Batch Document Deletion:** Documents must be deleted individually via `DELETE /documents/:id`.
4. **No Public Sharing / Collaborator Access:** All documents and conversations are strictly isolated to the authenticated user tenant.
5. **Turn Serialization:** A conversation permits only **one active message turn at a time**. Concurrent requests to the same conversation return HTTP 409 (`CONVERSATION_LOCKED`).
6. **No Client-Configured Models:** In local mode, embeddings are strictly managed server-side with Ollama (`nomic-embed-text`), and chat generation with Ollama (`gemma3:4b`).
7. **Strict File Formats:** Only `.pdf` and `.docx` are accepted. Renaming arbitrary files or `.zip` archives to `.docx` is rejected by ZIP XML structure inspection.
8. **No Token-Level Resumable Streams:** Reconnecting does not resume from the last received delta, and the server does not support `Last-Event-ID` replay. Always query persisted conversation messages after an interrupted stream to determine turn completion.
