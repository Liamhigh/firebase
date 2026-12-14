# Master Task List — Verum Omnis Guardian Fraud Firewall

**Document Purpose:** All tasks organized by priority (P0-P4). Check off as completed. 35 tasks are mandatory.

**Last Updated:** 2026-12-14
**Version:** 5.2.7

---

## P0 — Critical Path (Must Complete First)

These tasks are blockers. Nothing else can be considered complete until these are done.

| # | Task | Status | Owner | Related Build |
|---|------|--------|-------|---------------|
| 1 | Pipeline engine processes transactions end-to-end | [x] | Core | 1.9 |
| 2 | Constitution loads and validates at startup | [x] | Core | 1.1 |
| 3 | SHA-512 hash generation works | [x] | Core | 1.2 |
| 4 | Sealing service produces valid sealed PDFs | [x] | Core | 1.7 |
| 5 | Seal credit ledger tracks balance correctly | [x] | Core | 1.3 |
| 6 | Commission calculation (20%) is accurate | [x] | Core | 1.4 |
| 7 | Rule engine evaluates bank-configurable rules | [x] | Pipeline | 1.8 |
| 8 | Deterministic mode works without AI (offline) | [x] | Pipeline | 1.10 |
| 9 | Triple-AI consensus validates fraud alerts | [~] | AI | 2.6 — deterministic consensus wired; live per-model votes pending llama servers |
| 10 | llama.cpp loads and runs GGUF models locally | [~] | AI | 2.5 — per-model VO_LLAMA_URL_* servers wired + verify-models probes; in-process GGUF loading not done |
| 11 | HTTP server starts and serves API | [x] | API | 6.1 |
| 12 | API endpoints return correct responses | [x] | API | 6.2 |

**P0: 11/12 complete (92%)**

---

## P1 — Core (Required for Production)

| # | Task | Status | Owner | Related Build |
|---|------|--------|-------|---------------|
| 13 | OpenTimestamps submits hashes to Bitcoin blockchain | [x] | Sealing | 3.5 — offline/live modes, honest statuses |
| 14 | Seal verification detects tampering | [x] | Sealing | 3.6 — tests/e2e.test.ts TAMPERED case |
| 15 | Classification banners render on every page | [x] | Sealing | 3.4 — grey banner on cover + all pages |
| 16 | Vault storage persists sealed documents | [x] | Storage | - |
| 17 | Ledger storage persists credit transactions | [x] | Storage | - |
| 18 | SMTP email delivery to Verum (commission invoice) | [x] | Notify | 4.1 — outbox + retries + dead-letter |
| 19 | SMTP email delivery to bank (sealed report) | [x] | Notify | 4.2 |
| 20 | Privacy wall: Verum emails cannot contain evidence | [x] | Notify | 4.5 |
| 21 | Mistral agent deployment works | [~] | Agents | 2.4 — deterministic fallback; live Mistral via VO_LLAMA_URL_MISTRAL |
| 22 | Agent coordination (multiple concurrent agents) | [x] | Agents | - — pool, concurrency 3, per-agent timeout |
| 23 | Gemma 3 produces 14-section court-ready reports | [ ] | AI | - |
| 24 | Evidence anchor format validation | [ ] | AI | 2.9 |
| 25 | 10-word prompt limit enforced at runtime | [x] | AI | 2.8 |
| 26 | Invoice status tracking (ISSUED/PAID/OVERDUE) | [x] | Commission | 5.5 — markInvoicePaid + OVERDUE sweep + routes |
| 27 | API authentication and role-based access | [x] | API | 6.9 — hashed keys, roles, timingSafeEqual |
| 28 | Docker container builds and runs | [x] | Deploy | 7.1 |
| 29 | Docker Compose orchestration works | [x] | Deploy | 7.2 |
| 30 | Volume mounts for vault and config persist | [x] | Deploy | 7.5 |

**P1: 15/18 complete (83%)**

---

## P2 — Feature (Important but Not Blockers)

| # | Task | Status | Owner | Related Build |
|---|------|--------|-------|---------------|
| 31 | Web console UI for compliance officers | [x] | UI | 6.7 |
| 32 | Multi-user sessions (shared investigations) | [ ] | UI | - |
| 33 | Chat interface for AI interaction | [x] | UI | - — web/chat.html + POST /v1/chat |
| 34 | Vault file selection for AI analysis | [~] | UI | - — vault.html lists files |
| 35 | Deep research from internet sources | [ ] | AI | - |
| 36 | Mistral agent deployment from chat | [ ] | AI | - |
| 37 | B7 legal mapping for multiple jurisdictions | [ ] | AI | - |
| 38 | Seven-category contradiction reporting | [ ] | AI | - |
| 39 | Four Pillars of Fraud analysis in reports | [ ] | AI | - |
| 40 | Contradiction Matrix table generation | [ ] | AI | - |
| 41 | Perjury analysis section | [ ] | AI | - |
| 42 | Court-Ready Declaration generation | [ ] | AI | - |
| 43 | Triple verification panel in reports | [ ] | AI | - |
| 44 | Nine-Brain consensus table in reports | [ ] | AI | - |
| 45 | API rate limiting per institution | [x] | API | 6.10 — per-key token bucket, 429 + Retry-After |
| 46 | Request/response full audit logging | [x] | API | 6.11 — vault/api-audit.jsonl, daily rotation |
| 47 | GPU support in Docker (NVIDIA runtime) | [ ] | Deploy | 7.4 |
| 48 | Auto-scaling configuration | [ ] | Deploy | 7.8 |

**P2: 6/18 complete (33%)**

---

## P3 — Advanced (Future Enhancement)

| # | Task | Status | Owner | Related Build |
|---|------|--------|-------|---------------|
| 49 | Online Judicial Retrieval System (OJRS) | [ ] | AI | - |
| 50 | VITS (Verum Identity Trust System) | [ ] | AI | - |
| 51 | Audio/video forensics (B8) | [ ] | AI | - |
| 52 | Deepfake detection | [ ] | AI | - |
| 53 | Timeline visualization UI | [ ] | UI | - |
| 54 | Kubernetes deployment manifests | [ ] | Deploy | 7.7 |
| 55 | Health check endpoint for Docker | [x] | Deploy | 7.3 — /health + /ready, compose healthcheck on /ready |
| 56 | Collaborative annotations on evidence | [ ] | UI | - |
| 57 | Case management system integration | [ ] | API | - |
| 58 | Regulatory report generation (FICA, etc.) | [ ] | AI | - |
| 59 | Export to encrypted JSON format | [ ] | UI | - |
| 60 | Print with QR verification code | [ ] | UI | - |
| 61 | Anti-harassment monitor for email | [ ] | Notify | - |
| 62 | Biometric authentication | [ ] | Auth | - |

**P3: 0/14 complete (0%)**

---

## P4 — Polish (Nice to Have)

| # | Task | Status | Owner | Related Build |
|---|------|--------|-------|---------------|
| 63 | CORS configuration for bank origins | [x] | API | 6.12 — cors_allowed_origins, default [] |
| 64 | Delivery confirmation and retry logic | [x] | Notify | 4.7 — 1m/5m/30m/2h backoff, dead-letter |
| 65 | Commission reporting dashboard | [x] | UI | 5.6 — /api/v1/admin/commission-summary by month |
| 66 | Performance optimization (throughput) | [ ] | Core | - |
| 67 | Bulk sealing (multiple documents) | [x] | Sealing | 3.7 — POST /v1/seal/batch all-or-none |
| 68 | Low balance email alerts | [ ] | Notify | - |
| 69 | Environment variable documentation | [x] | Docs | - — bank-config-template.env + BANK_INSTALLATION_GUIDE.md |
| 70 | API documentation (OpenAPI/Swagger) | [ ] | Docs | - |
| 71 | Web UI theming (light/dark mode) | [ ] | UI | - |

**P4: 5/9 complete (56%)**

---

## Summary

| Priority | Complete | Total | Mandatory |
|----------|----------|-------|-----------|
| P0 — Critical | 11 | 12 | 12 |
| P1 — Core | 15 | 18 | 15 |
| P2 — Feature | 6 | 18 | 5 |
| P3 — Advanced | 0 | 14 | 1 |
| P4 — Polish | 5 | 9 | 2 |
| **TOTAL** | **37** | **71** | **35** |

**Next priority:** Live per-model AI inference (tasks #9/#10/#21), 14-section court-ready reports (#23), performance benchmarks.

---

*Update this file as tasks are completed. Mark done tasks with [x].*
