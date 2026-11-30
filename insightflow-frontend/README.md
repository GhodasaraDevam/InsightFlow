# InsightFlow Frontend

Production-ready React & TypeScript single-page application for InsightFlow, an AI-powered document intelligence and grounded Retrieval-Augmented Generation (RAG) platform.

---

## 1. Tech Stack

- **Framework:** React 19 + TypeScript (ES2020)
- **Build Tool:** Vite 6 with `@tailwindcss/vite`
- **Styling:** Tailwind CSS v4 with custom CSS custom property theme tokens
- **State Management:** Zustand (in-memory auth session, UI state)
- **Server Cache & Querying:** TanStack React Query v5 (polling, query caching, invalidation)
- **Routing:** React Router v7 with protected route wrappers
- **HTTP Client:** Centralized Axios instance with silent refresh interceptors & anti-CSRF headers
- **Streaming:** Custom Fetch-based Server-Sent Events (SSE) reader supporting arbitrary chunk boundaries, CRLF/LF line endings, and multiline data
- **Markdown & Icons:** ReactMarkdown, Lucide React, React Hot Toast
- **Testing:** Vitest + React Testing Library + JSDOM

---

## 2. Prerequisites

- **Node.js:** `>= 20.0.0`
- **npm:** `>= 10.0.0`
- **Backend:** InsightFlow backend running at `http://localhost:5000`

---

## 3. Environment Configuration

Copy `.env.example` to `.env` or create `.env` in the root of `insightflow-frontend`:

```bash
cp .env.example .env
```

Default variables:
```env
VITE_API_BASE_URL=http://localhost:5000/api/v1
VITE_FRONTEND_URL=http://localhost:5173
```

> **Security Note:** Never store production secrets, API keys, or access tokens in `.env` files.

---

## 4. Getting Started

### 1. Install dependencies
```bash
npm install
```

### 2. Start development server
```bash
npm run dev
```
The application will be accessible at: `http://localhost:5173`

### 3. Run type checking
```bash
npm run typecheck
```

### 4. Run tests
```bash
npm test
```

### 5. Build for production
```bash
npm run build
```

---

## 5. Security & Authentication Architecture

- **In-Memory Access Token:** Access tokens have an approximate 15-minute lifespan and are kept strictly in-memory (in Zustand/api-client closure). They are never saved to `localStorage`, `sessionStorage`, or JavaScript-accessible cookies to eliminate XSS token theft vectors.
- **HttpOnly Refresh Cookie:** Silent refresh utilizes a secure, `HttpOnly`, `SameSite: Lax` cookie scoped to `/api/v1/auth`.
- **Anti-CSRF Protection:** All mutating requests send custom client headers (`X-Requested-With: XMLHttpRequest`) to guarantee browser preflights and satisfy CSRF policies.
- **Silent Refresh Interceptor:** The Axios response interceptor queues concurrent failed 401 requests while a single refresh executes, rotating the session and safely retrying pending requests without infinite loops.
- **SSE Stream Interruption Recovery:** The streaming RAG client does not blindly retry or duplicate prompts on network termination; it queries persisted conversation message history to reconcile authoritative backend state.

---

## 6. Project Structure

```
insightflow-frontend/
├── src/
│   ├── __tests__/            # Unit and component integration tests
│   ├── components/
│   │   ├── layout/           # AppLayout, responsive sidebar, navbar
│   │   └── shared/           # ProtectedRoute, LoadingScreen
│   ├── lib/                  # Utilities (formatting, status badges, errors)
│   ├── pages/
│   │   ├── LoginPage.tsx
│   │   ├── RegisterPage.tsx
│   │   ├── DashboardPage.tsx
│   │   ├── DocumentsPage.tsx
│   │   ├── DocumentDetailPage.tsx
│   │   ├── ChatPage.tsx      # RAG chat with live SSE streaming & citations
│   │   ├── SearchPage.tsx    # Hybrid & vector retrieval interface
│   │   ├── ProfilePage.tsx
│   │   ├── SettingsPage.tsx
│   │   └── NotFoundPage.tsx
│   ├── services/
│   │   └── api/              # Centralized API contracts & SSE client
│   ├── stores/               # Zustand auth & UI state stores
│   ├── types/                # Strongly typed request/response contracts
│   ├── App.tsx               # Route declarations & lazy-loading
│   ├── main.tsx              # Application entrypoint & React Query setup
│   └── index.css             # Tailwind v4 configuration & theme tokens
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── vitest.config.ts
```
