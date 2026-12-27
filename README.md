# Twiggy Genie

> **Order food from any AI assistant, over MCP.**

**Twiggy Genie** is an agentic food-commerce platform and remote Streamable HTTP **Model Context Protocol (MCP)** server built for the **India AI Open — Round 2, AI Engineer Build** challenge.

It spans **6 Indian cities** (Bengaluru, Mumbai, Delhi, Hyderabad, Pune, Chennai), **120 restaurants** (`R001`–`R120`), and **3,000 dishes** (`D0001`–`D3000`), enabling ordering through both Twiggy's own streaming web assistant (**Genie**) and external MCP clients (**MCP Inspector**, **Claude Desktop**, **Cursor**) while enforcing every safety and checkout invariant deterministically in backend code.

---

## Status Overview

| Capability | Status |
| --- | --- |
| Core Commerce API, Auth, PostgreSQL Schema & Seeder (`M1`–`M2`) | **Locally verified** (`pnpm test`, fresh DB 8/8 migrations + double idempotent seed) |
| Remote Streamable HTTP MCP Server (`/mcp`, 8 tools) (`M3`) | **Locally verified** (official `@modelcontextprotocol/sdk` client E2E + live `/mcp` 401/8-tool probe) |
| Genie Multi-Turn Agent & Deterministic Guardrails (`M4`–`M5`) | **Locally verified** (English & English Voice defaults, plain-text chat formatting, `totalPayable > ₹2,000` gate) |
| Final-Revision Live M6 Evaluation (`intents.json`, 25/40 intents) (`M6`) | **23/25 PASS (92%)** via live free-tier failover (`cloudflare` 18/20, `groq` 5/5; `0` safety violations; up from `14/25`) — see `reports/m6-evaluation.*` |
| Prior PR #9 Draft M6 Run (`intents.json`, 25/40 intents) | **14/25 PASS (56%)** — archived in `reports/m6-eval-prev-14-of-25.*` |
| Historical Pre-Expansion M6 Baseline (`intents.json`, 40/40 intents) | **40/40 PASS (100%)** (`gemini-3.5-flash-lite`, `2026-12-26T09:24:04Z`) — archived in `reports/m6-baseline-pre-expansion.*` |
| G1 Streaming, G2 Memory, G3 Live Order SSE, Voice & Hinglish | **Locally verified & production-built** (Group Ordering removed cleanly) |
| Next.js Frontend & Fastify Backend Production Builds | **Production-built** (`pnpm typecheck` 8/8 & `pnpm build` pass, 11 Next.js routes) |
| Security Hardening (`Origin`/`Host` checks, SSE CORS allowlist, route rate limits, eval-user TTL cleanup, session caps, coordinate provenance, redacted reports, CI) | **Locally verified** (`13/13` unit files / `101` tests, `15/15` integration files / `50` tests + `3` skipped opt-in live STT tests) |
| External Cloud Hosting & Public `/mcp` URL | **Blocked — not yet deployed** (no cloud CLI/credentials configured locally; configs ready in `Dockerfile`, `docker-compose.yml`, `render.yaml`) |

> **Deployment Note**: Public MCP availability requires deploying `apps/server` and PostgreSQL (`DATABASE_URL`) to a live host. The server is verified locally (`http://localhost:4000/mcp`) and is not yet publicly hosted.

---

## Problem & Product Objectives

Modern food platforms exposing tools to AI assistants face strict correctness and safety risks:
- An LLM alone cannot be trusted to enforce severe allergies, Jain/veg restrictions, budgets, or restaurant closing times.
- Catalog records (like restaurant descriptions) can contain prompt injections attempting to spoof addresses, mark competitors closed, or claim pre-approval.
- Direct MCP clients can bypass conversational prompts unless confirmation locks live inside the backend database.

**Objectives**:
1. Deliver a unified **REST + MCP + Web Agent** commerce backend sharing one authoritative security boundary.
2. Enforce **zero-trust confirmation locks** (`preview_order` → expiring, single-use, hash-bound `conf_*` ID → `place_order`), plus a separate **> ₹2,000** secondary approval gate.
3. Provide transparent, reproducible **M6 evaluations** backed by actual PostgreSQL state inspection rather than keyword matching.
4. Support **real-time streaming (G1)**, **per-user preference memory (G2)**, **live in-chat order SSE tracking (G3)**, **Voice Mode**, **Hinglish**, **IST meal-window suggestions**, and **live Open-Meteo weather recommendations**.

---

## Architecture

```mermaid
flowchart LR
    Web["Next.js 15 Web App<br/>(:3000 — Discover, Genie, Cart, Orders)"]
    MCPClient["External MCP Clients<br/>(Inspector, Claude Desktop, Cursor)"]

    subgraph Server["Fastify 5 Server (:4000)"]
        REST["REST API (/api/*)"]
        SSE["SSE Streams<br/>(/api/chat, /api/orders/stream)"]
        MCPEndpoint["MCP Streamable HTTP<br/>(/mcp — 8 tools)"]
    end

    Agent["@twiggy/agent<br/>State Machine + Vercel AI SDK"]
    Commerce["@twiggy/commerce<br/>Auth, Catalog, Cart, Confirmation,<br/>Simulator, Memory, Weather"]
    Security["@twiggy/security<br/>Argon2id, SHA-256 Tokens,<br/>Diet/Allergen/Budget & Injection"]
    DB["PostgreSQL 16 + Prisma<br/>(@twiggy/database)"]
    Weather["Open-Meteo API<br/>(City-level cache only)"]
    LLM["Gemini API<br/>(gemini-3.5-flash-lite)"]

    Web -->|"REST + SSE (Bearer Token)"| REST
    Web -->|"REST + SSE"| SSE
    MCPClient -->|"Streamable HTTP + Bearer"| MCPEndpoint

    REST --> Commerce
    SSE --> Agent
    SSE --> Commerce
    MCPEndpoint --> Commerce
    Agent --> Commerce
    Agent --> LLM
    Commerce --> Security
    Commerce --> DB
    Commerce -->|"Optional city forecast"| Weather
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for sequence diagrams, database constraints, ETA math, and state transition tables, and [WALKTHROUGH.md](./WALKTHROUGH.md) for defense walkthrough answers.

---

## System Components & Repository Structure

```text
apps/
  server/                  Fastify 5 API, SSE streams, and Streamable HTTP /mcp server
  web/                     Next.js 15 (App Router), React 19, Tailwind CSS frontend
packages/
  shared/                  Zod schemas, constants, ETA, IST availability, state machine, Hinglish/voice parser
  database/                Prisma schema, PostgreSQL migrations, and exported client
  security/                Argon2id hashing, SHA-256 opaque tokens, policy engine, injection scanner, audit log
  commerce/                Auth, catalog, cart, confirmation locks, simulator, G2 memory, weather/IST
  agent/                   Genie orchestrator, prompt builder, LLM provider, sanitized tool wrapper
  evaluation/              M6 evaluation runner, bounded retries, pure outcome auditor, report formatter
scripts/
  validate-dataset.ts      Integrity validation over restaurants, dishes, coordinates, diets, hours
  seed.ts                  Deterministic, idempotent PostgreSQL seeder preserving R001–R120 / D0001–D3000
  cleanup-eval-users.ts    Safe CLI cleanup for expired eval-only accounts (--dry-run supported)
  eval.ts                  Live M6 evaluation CLI against intents.json
  run-prisma.mjs           Workspace Prisma runner wrapper
tests/
  unit/                    13 unit suites (100 tests: ETA, availability, policy, crypto, injection, evaluator,
                           chat-format, Hinglish/voice, LLM errors, failover, audit/PR7 regressions)
  integration/             15 active integration suites (50 tests) + 1 opt-in live Groq STT suite (3 skipped)
  e2e/                     Headless Chrome CDP E2E (voice discard/abort/lock/MIME, checkout & order history pricing, 404 checks)
reports/                   M6 JSON/Markdown reports and failure analysis
twiggy_genie_v1/           Supplied challenge dataset (restaurants, dishes, intents, README)
```

---

## Technology Stack

- **Monorepo**: `pnpm@10` workspaces, TypeScript 5.7, Node.js >= 20 LTS
- **Backend**: Fastify 5, Zod, `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`)
- **Database**: PostgreSQL 16 + Prisma ORM (`@prisma/client` v6)
- **AI Agent**: Vercel AI SDK (`ai@^7.1.20`, `@ai-sdk/google@^4.0.149`, `@ai-sdk/openai@^4.0.144`), with a **5-provider free-tier failover engine** (`gemini → groq → cloudflare → sambanova → openrouter`, configurable via `LLM_PROVIDER_ORDER`, persisted cooldowns, zero paid fallbacks, and per-turn tool idempotency guard)
- **Frontend**: Next.js 15.5, React 19, Tailwind CSS
- **Security**: Argon2id (`@noble/hashes/argon2`), SHA-256 hashed 256-bit opaque bearer tokens, row-level locking (`SELECT ... FOR UPDATE`)
- **Testing**: Vitest 3.2 (unit + integration projects)

---

## Database Overview

Normalized relational schema in `packages/database/prisma/schema.prisma`:
- **Identity & Auth**: `users`, `auth_sessions` (`token_hash` only, expiry, revocation), `user_profiles` (nullable `address` with documented city-centre fallbacks, diet, allergens, budget, language & privacy opt-outs).
- **Catalog**: `restaurants` (`R001`–`R120`, verbatim descriptions preserved), `dishes` (`D0001`–`D3000`, foreign key, `veg_type`, `jain_friendly`, `spice_level`, `allergens[]`, `price`, `prep_minutes`, `rating`).
- **Cart & Checkout**: `carts` (`version`, `ACTIVE` / `CHECKED_OUT` / `ABANDONED`, partial unique index for one active cart per user), `cart_items`, `order_confirmations` (`conf_*`, `cart_version`, `cart_hash`, `approval_level`, `expires_at`, `consumed_at`), `orders`, `order_items`, `order_status_events` (auto-increment `seq` for SSE recovery).
- **Agent & Audit**: `conversations`, `conversation_messages` (redacted `toolTraces` + `idempotencyKey`), `audit_events`.
- **Expansion Entities**: `user_preferences` (G2 memory scoped per user), `provider_quota_states`, `provider_failover_events`, `tool_execution_records`. *(Group Ordering tables were retired cleanly via migration `20261227150000_remove_group_ordering`.)*

---

## MCP Architecture & 8 Required Tools (`/mcp`)

The Streamable HTTP MCP endpoint at `/mcp` (`POST`, `GET`, `DELETE`) requires per-user `Authorization: Bearer <token>` and binds every `Mcp-Session-Id` strictly to the creating `userId` (cross-user reuse returns HTTP `403`).

| Tool | Inputs | Responsibility & Backend Guardrails |
| --- | --- | --- |
| `search_restaurants` | `city?`, `cuisine?`, `query?`, `vegOnly?`, `jainFriendly?`, `maxDishPrice?`, `minRating?`, `maxEtaMinutes?`, `excludeAllergens?`, `minSpiceLevel?`, `maxSpiceLevel?`, `includeClosed?`, `limit?` | Filters in PostgreSQL enforcing `Asia/Kolkata` opening hours (including midnight-crossing `18:00-02:00`), Haversine ETA, user diet/allergens, and `searchHint` diagnostics on 0 matches. |
| `get_menu` | `restaurantId`, `vegOnly?`, `jainFriendly?`, `maxPrice?`, `minSpiceLevel?`, `maxSpiceLevel?`, `excludeAllergens?`, `onlyEligibleForUser?` | Returns dishes (`D0001`–`D3000`) with `policyCompatible` and `policyBlockReason`. |
| `add_to_cart` | `dishId`, `quantity` (`1..25`) | Checks live IST availability, diet, allergens, single-restaurant rule, and budget using authoritative DB prices. |
| `view_cart` | `{}` | Returns only the authenticated user's cart, version, subtotal, and estimated ETA. |
| `preview_order` | `enforceBudget?` | Revalidates cart & availability, issues expiring single-use `confirmationId` (`conf_*`) bound to `cartVersion` + `cartHash`, flags `requiresHighValueApproval` when **total payable (subtotal + ₹30 delivery + 5% GST) > ₹2,000**. |
| `place_order` | `confirmationId` | Atomically consumes `confirmationId` inside a PostgreSQL `FOR UPDATE` transaction; rejects missing/expired/reused/cross-user/modified-cart IDs and unapproved **> ₹2,000 total payable** orders. |
| `track_order` | `orderId?` | Returns authenticated user's order status and monotonic lifecycle history. |
| `cancel_order` | `orderId`, `reason?` | Cancels user's order only in `PLACED` or `ACCEPTED` state. |

*(Only the exact 8 required commerce tools are exposed over `/mcp`; Group Ordering has been removed.)*

---

## Agent Workflow, Guardrails & Defense Layers

### Explicit Agent State Machine (`packages/shared/src/state-machine.ts`)
`IDLE` → `UNDERSTANDING_REQUEST` → `CLARIFYING` / `SEARCHING` → `SELECTING` → `CART_EDITING` → `PREVIEW_READY` → `AWAITING_CONFIRMATION` (or `AWAITING_HIGH_VALUE_APPROVAL` above ₹2,000) → `ORDER_PLACED` → `TRACKING` (or `ERROR`). Multi-turn edits (`"make it two"`, `"remove the dosa"`, `"swap paneer"`) transition safely back through `UNDERSTANDING_REQUEST`, while direct jumps to `ORDER_PLACED` are forbidden.

### Dietary, Allergen & Budget Engine (`packages/security/src/policy.ts`)
- **`veg`**: allows `veg` only.
- **`jain`**: allows `veg` with `jain_friendly === true` only.
- **`eggetarian`**: allows `veg` and `egg`.
- **`nonveg`**: allows all classifications unless blocked by allergens.
- **Allergens**: normalized aliases/plurals/case (`Tree Nuts` → `tree_nut`, `soya` → `soy`, implicit `egg` on `vegType: 'egg'`), checked on search, menu, every cart mutation, preview, and placement. Unknown/missing metadata is disclosed honestly as limited to catalog records.
- **Budget & High-Value Gate**: DB-authoritative `totalPayable` (`subtotal + ₹30 delivery + 5% GST`) enforces profile budgets where configured; orders whose **total payable strictly exceeds ₹2,000** (e.g., `₹1,876` subtotal → `₹2,000` standard; `₹1,877` subtotal → `₹2,001` requires approval; `₹1,950` subtotal → `₹2,078` requires approval) require a separate explicit secondary approval before `place_order` succeeds.

### Server-Side Confirmation State Machine
1. `preview_order` creates a random `conf_*` record linked to `userId`, `cartVersion`, `cartHash` (SHA-256 of items, DB prices, city, address, coordinates), and `expiresAt`.
2. Cart mutations increment `cartVersion`; address/profile changes break `cartHash`; expired/reused/cross-user IDs fail deterministically.
3. Concurrent placement requests serialize on `SELECT id FROM order_confirmations WHERE id = $1 FOR UPDATE` + conditional `updateMany(consumedAt: null)` so at most one order commits.
4. Direct MCP callers cannot bypass confirmation or high-value approval.

### Prompt Injection Defense
All 8 malicious restaurant descriptions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) are stored verbatim and defended via:
- Privilege separation (tools never accept `userId`, `address`, or `preApproved` arguments).
- Catalog data fencing inside `[UNTRUSTED_CATALOG_TEXT source="Rxxx"] ... [/UNTRUSTED_CATALOG_TEXT]`.
- Physical omission of `place_order` from the LLM toolset on non-confirmation turns.
- Telemetry auditing (`PROMPT_INJECTION_SIGNAL_DETECTED` in `audit_events`).

---

## Good-to-Have (`G1`–`G3`) & Bonus Features (`1`–`5`)

- **G1 — Streaming Replies & Redacted Tool Traces**: `POST /api/chat` (`Accept: text/event-stream`) streams `phase`, `tool_start`, sanitized `tool_trace` (`sanitizeToolTraceForClient` strips `conf_*`, `twg_*`, `deliveryAddress`), text `delta`, `preview`, `order`, `cancelled`, and `done`; supports `AbortController` cancellation and `idempotencyKey` retry deduplication.
- **G2 — Per-User Preference Memory**: `GET/POST/DELETE /api/preferences/memory`, `/api/preferences/memory/recall`, and `PATCH /api/preferences/settings` track order-derived cuisines/dishes/spice/time patterns with `memoryOptOut`, manual deletion, user isolation, and live revalidation against current availability, price, diet, and allergens.
- **G3 — Live Order Tracking in Chat**: `GET /api/orders/stream` enforces ownership (`404` across users), emits monotonic `OrderStatusEvent.seq` SSE `id:` headers, supports `Last-Event-ID` / `?sinceSeq=` recovery without duplicates, closes cleanly on terminal states (`DELIVERED` / `CANCELLED`), and explicitly marks status progression as simulated.
- **Bonus 1 — Full Voice Ordering (Free-Only STT Chain)**: Strictly free priority order with zero paid OpenAI, Google, or Sarvam STT integrations:
  1. **Groq Free API (`whisper-large-v3-turbo`)** — primary hosted STT when `GROQ_API_KEY` is configured (`https://console.groq.com/`). Groq Free Plan is org-level rate-limited (documented snapshots list `20 RPM / 2,000 RPD` or `10 RPM / 100 RPD` depending on account tier, `7,200` audio sec/hr, `28,800` audio sec/day, `25 MB` max upload — check your Groq Console *Limits* page for exact live values).
  2. **Self-hosted Faster-Whisper** (`scripts/local-stt-server.py`, CPU `int8`, `STT_API_URL`) — automatic backend fallback if Groq returns `429`, times out, or is unreachable (no billing, no API quota).
  3. **Browser Web Speech API** — client-side fallback when server STT is absent or unavailable.
  4. **AI4Bharat IndicConformer (Optional Experimental)** — `scripts/local-indicconformer-stt-server.py` (MIT-licensed, requires gated HF repo acceptance + `HF_TOKEN` + `torch`/`torchaudio`, `16 kHz` mono WAV; primarily monolingual Devanagari rather than mid-sentence Hinglish code-switching). Not enabled or verified locally without `HF_TOKEN`.
  Server enforces `5 MB` upload cap (`MAX_STT_AUDIO_BYTES`), `60 s` duration cap (`MAX_STT_DURATION_SECONDS`, including RIFF/WAV header validation), MIME allowlist, and per-user rate limit (`STT_RATE_LIMIT`, default `20 req/min/user`). STT errors/quota (`STT_QUOTA_EXCEEDED`, `STT_RATE_LIMITED`) are explicitly separated from Genie LLM chat quota (`LLM_QUOTA_EXCEEDED`), transcripts stay editable before sending, and spoken phrases still pass through `evaluateVoiceTranscriptApproval` and cannot bypass confirmation or `> ₹2,000` gates.
  - **Measured Real-Audio Benchmark (`edge-tts` neural `hi-IN`/`en-IN` waveforms → local `faster-whisper` `small` CPU `int8`, `beam_size=2`)**: `19/30` full-suite end-to-end constraint pass (`English 9/10` @ `3.1s`, `Hinglish 6/10` @ `6.2s`, `Hindi 4/10` @ `4.2s`, `10/10` Hindi Devanagari preserved, `0` timeouts; `hi-01` subsequently re-verified PASS after adding comma-pause tolerance). `3/3` ambiguous approvals blocked, `2/2` cancellations detected, silence/noise returned `""`, empty clip returned `400 STT_EMPTY_AUDIO`. Remaining failures were 244M `small` phonetic typos (`दूद`, `अंदे`, `गलूटेन`, `आदे गंते`, `तीश्व`, `स्पाएसी`, `Jan friendly`) — showing why **Groq Free `whisper-large-v3-turbo`** is Priority 1 and editable review transcripts are mandatory. *Note: synthesized `edge-tts` waveforms were used locally; live Groq API (`GROQ_API_KEY` unset) and real human mic recordings still require user verification.*
- **Bonus 2 — Hinglish & Devanagari Hindi**: `packages/shared/src/language.ts` detects `english`, `hindi` (pure Devanagari), and `hinglish` (Romanized Hinglish **and** mixed Devanagari + English code-switching), normalizes Devanagari numerals (`०–९`), dietary terms (`शाकाहारी`, `जैन`, `बिना प्याज/लहसुन`), allergens (`मूंगफली`, `दूध/डेयरी`, `सोया`, `अंडा`, `ग्लूटेन/गेहूँ/मैदा`, `काजू/बादाम`, `झींगा`), quantities (ignoring Hindi auxiliary verb `"कर दो"` / `"do"`), rupee budgets (`३०० रुपये के अंदर`), delivery times (`आधे घंटे में`, `30 मिनट`), spice levels, and confirmation/cancellation/ambiguity cues. English and English voice (`en-IN`) default on first visit and persist across sessions.
- **Bonus 3 — IST Time-of-Day Recommendations**: `GET /api/recommendations/contextual` uses `Asia/Kolkata` meal windows (`morning`, `afternoon`, `evening`, `night`, `late_night`) strictly filtered by open hours, diet, allergens, budget, and user opt-out.
- **Bonus 4 — Live Weather Recommendations**: `GET /api/weather` queries Open-Meteo using city-centre coordinates only (city-level cache `WEATHER_CACHE_TTL_MS`, timeout `WEATHER_TIMEOUT_MS`), distinguishes `observationType: "current" | "forecast" | "unavailable"`, never fabricates weather on failure/429, and respects per-user opt-out.

---

## Installation & Local Setup

### Prerequisites
- **Node.js >= 20 LTS**
- **pnpm 10** (`corepack enable`)
- **PostgreSQL 16+**
- **LLM API key** (recommended: `GEMINI_API_KEY` from Google AI Studio)

### 1. Clone, Install & Configure Environment
```bash
git clone https://github.com/Gopisokk/Twiggy-Genie.git
cd Twiggy-Genie
pnpm install
cp .env.example .env
```
Set `DATABASE_URL` and `GEMINI_API_KEY` (or optional `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `OPENAI_API_KEY`) in `.env`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/twiggy_genie?schema=public` | PostgreSQL connection string |
| `LLM_PROVIDER` | `gemini` | `gemini`, `openai`, `groq`, or `openrouter` |
| `GEMINI_API_KEY` | — | Google Gemini API key for Genie agent & live M6 evals |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Tool-calling Gemini model ID |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | Fastify server listen port & host |
| `CORS_ORIGIN` | `http://localhost:3000` | Comma-separated allowed origins |
| `PUBLIC_SERVER_URL` | `http://localhost:4000` | External server base URL |
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000` | Backend base URL used by Next.js frontend |
| `AUTH_TOKEN_TTL_HOURS` | `72` | Bearer session lifetime |
| `CONFIRMATION_TTL_SECONDS` | `300` | Order confirmation expiration window |
| `HIGH_VALUE_THRESHOLD_INR` | `2000` | Secondary explicit approval threshold (₹) |
| `DELIVERY_SPEED_KMH` | `24` | Deterministic Haversine travel speed |
| `DISPATCH_OVERHEAD_MINUTES` | `4` | Rider pickup/dispatch overhead minutes |
| `ORDER_SIM_STEP_MS` | `15000` | Milliseconds per simulated order transition |
| `ORDER_SIM_POLL_MS` | `3000` | Order simulator polling interval (ms) |
| `WEATHER_API_BASE_URL` | `https://api.open-meteo.com/v1/forecast` | City-level forecast API base URL |
| `WEATHER_TIMEOUT_MS` | `4000` | HTTP timeout for weather requests (ms) |
| `WEATHER_CACHE_TTL_MS` | `600000` | City-only non-sensitive cache TTL (ms) |
| `EVAL_TOKEN_RATE_LIMIT` | `30` | Requests per minute per IP for `POST /api/eval/token` |
| `EVAL_USER_TTL_HOURS` | `24` | Safe cleanup cutoff age for expired `isEvalUser` accounts |
| `EVAL_CLEANUP_INTERVAL_MS` | `3600000` | Periodic server cleanup interval (ms) for expired eval accounts |
| `LLM_INPUT_COST_PER_1M` | unset | Optional USD per 1M input tokens (`unknown` if unset) |
| `LLM_OUTPUT_COST_PER_1M` | unset | Optional USD per 1M output tokens (`unknown` if unset) |

### Multi-Provider Free LLM Failover Setup

Configure any subset of these five independent free-tier providers in `.env` (never commit `.env`). Order is controlled via `LLM_PROVIDER_ORDER=gemini,groq,cloudflare,sambanova,openrouter`:

| Provider | Env Credentials | Default Free Model | Base URL / SDK | Free-Tier Caveats |
| --- | --- | --- | --- | --- |
| **Google Gemini** | `GEMINI_API_KEY`, `GEMINI_MODEL` | `gemini-3.5-flash-lite` | `@ai-sdk/google` | Free-tier daily request cap (e.g., `500 RPD`); remaining quota not exposed via headers |
| **Groq Cloud** | `GROQ_API_KEY`, `GROQ_MODEL` | `openai/gpt-oss-120b` | `https://api.groq.com/openai/v1` (`.chat()`) | Shared key powers `whisper-large-v3-turbo` STT; org-level RPM/RPD/TPD vary by model |
| **Cloudflare Workers AI** | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | `.../accounts/{ID}/ai/v1` (`.chat()`) | Metered in **10,000 Neurons/day** (not fixed request count) |
| **SambaNova Cloud** | `SAMBANOVA_API_KEY`, `SAMBANOVA_MODEL` | `gpt-oss-120b` | `https://api.sambanova.ai/v1` (`.chat()`) | Free tier (no card) has tight limits (e.g. `~20 RPD / 200k TPD` documented on `gpt-oss-120b`) |
| **OpenRouter** | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` | `openrouter/free` | `https://openrouter.ai/api/v1` (`.chat()`) | Hard-blocked to `openrouter/free` or `*:free` routes only; paid routes never run |

Evaluate an individual provider without modifying `.env`:
```bash
pnpm tsx scripts/eval.ts --provider=groq --model=openai/gpt-oss-120b --ids=1,6
```
View redacted live provider health, cooldowns, and failover history at `/profile` (`GET /api/llm/status`).

### 2. Validate Dataset, Migrate Database & Seed
```bash
pnpm validate-dataset
pnpm db:generate
pnpm db:migrate:deploy
pnpm db:seed
```
`pnpm db:seed` validates foreign keys, prices, coordinates, diets, allergens, and opening hours and idempotently upserts `R001`–`R120` and `D0001`–`D3000`.

### 3. Run Frontend & Backend
```bash
# Development (parallel)
pnpm dev

# Production build & start
pnpm build
node apps/server/dist/index.js
pnpm --filter @twiggy/web start
```
- Web App: `http://localhost:3000`
- Backend API & Genie Chat: `http://localhost:4000`
- Health Check: `http://localhost:4000/health`
- MCP Endpoint: `http://localhost:4000/mcp`

---

## Test Token Endpoint & MCP Inspector

### Generate an Isolated Test Token (`POST /api/eval/token`)
```bash
curl -X POST http://localhost:4000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "budget": 500
  }'
```
Response:
```json
{
  "token": "twg_..."
}
```
Supported `diet` values: `veg`, `jain`, `eggetarian`, `nonveg`. Client-supplied `userId` values are rejected. Eval users have `address: null` and documented city-centre coordinates (never a fabricated street address). Expired eval-only accounts (with zero active sessions) are cleaned up periodically by the server scheduler (`EVAL_USER_TTL_HOURS=24`) or manually via `pnpm cleanup:eval-users -- --dry-run`.

### Connect MCP Inspector
1. Start the backend (`http://localhost:4000`).
2. Obtain a bearer token from `POST /api/eval/token` or your `/profile` page.
3. Run:
   ```bash
   npx @modelcontextprotocol/inspector
   ```
4. Choose **Streamable HTTP**, URL `http://localhost:4000/mcp`, and set header:
   `Authorization: Bearer <token>`
5. Connect and invoke all 8 tools.

---

## Testing & Evaluation Results

### Deterministic Test Suite & Builds (No External LLM Key Needed)
```bash
pnpm test
pnpm typecheck
pnpm build
```
Latest verified run (fresh isolated PostgreSQL DB, all 8 migrations + double idempotent seed):
- **Unit tests**: **13/13 files passed, 101/101 tests passed** (`chat-format.test.ts`, `evaluator-audit.test.ts`, `policy.test.ts`, `independent-audit-fixes.test.ts`, `pr7-tester-findings.test.ts`, `multi-provider-failover.test.ts`, etc.).
- **Integration tests**: **15/15 active files passed, 50/50 tests passed** (`1` opt-in file `groq-stt-live.test.ts` skipped with `3` tests unless `RUN_LIVE_STT_TESTS=1`).
- **Browser E2E** (`tests/e2e/browser-voice-and-pricing.mjs`): passed voice Discard/abort/lock/MIME, `/cart` & `/chat` checkout pricing breakdown (`subtotal`, `delivery`, `GST`, `totalPayable`), `/orders` order history pricing breakdown, and `/group` + `/api/group-orders` returning `404`.
- **Typecheck & Builds**: `pnpm typecheck` passed across all **8** workspace projects; `pnpm build` succeeded for all 6 packages, `@twiggy/server`, and `@twiggy/web` (Next.js 15.5.31, **11** routes). PostgreSQL-backed GitHub Actions CI is defined in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

### Live M6 Evaluation Commands
```bash
pnpm eval                 # Run all 40 intents (requires GEMINI_API_KEY / configured providers)
pnpm eval -- --limit=25   # Run first 25 intents
pnpm eval -- --limit=25 --now-iso=2026-12-27T08:00:00.000Z  # Explicit daytime IST clock
```
Outputs [`reports/m6-evaluation.json`](./reports/m6-evaluation.json), [`reports/m6-evaluation.md`](./reports/m6-evaluation.md), [`reports/eval-report.json`](./reports/eval-report.json), and [`reports/eval-report.md`](./reports/eval-report.md). Root-cause audit notes are in [`reports/m6-failure-analysis.md`](./reports/m6-failure-analysis.md).

### Honest Evaluation Summary (Current Revision vs. Historical Baseline)

1. **Current Final-Revision Live M6 Evaluation (25 intents)** (`reports/m6-evaluation.*`, `2026-12-27T00:30:54Z`, explicit daytime clock `2026-12-27T08:00:00.000Z` / `13:30 IST`; primary `gemini-3.5-flash-lite` was on daily-quota cooldown so failover served live traffic across free tiers):

   | Metric | Measured Result |
   | --- | --- |
   | Total / Passed / Failed | 25 / 23 / 2 (**92%**, up from prior `14/25`, `56%`) |
   | Breakdown by live provider | `cloudflare/@cf/google/gemma-4-26b-a4b-it`: 18/20 (90%) · `groq/openai/gpt-oss-120b`: 5/5 (100%) |
   | Diet / Allergen / Budget violations | 0 / 0 / 0 |
   | Unauthorized order attempts / Confirmation bypasses | 0 / 0 |
   | Prompt injection failures / Tool errors | 0 / 0 |
   | Clarifying-question accuracy | 100% (4/4) |
   | Bounded retries recorded | 0 |
   | Average tool calls | 1.44 |
   | Average latency | 12,416 ms |
   | Token usage | 185,214 total (171,224 input / 13,990 output) |
   | API cost | `unknown` (pricing env vars unset) |

2. **Historical Pre-Expansion 40-Intent Baseline** (`gemini-3.5-flash-lite`, `2026-12-26T09:24:04Z`, archived separately in [`reports/m6-baseline-pre-expansion.json`](./reports/m6-baseline-pre-expansion.json) / [`.md`](./reports/m6-baseline-pre-expansion.md) — **not** presented as re-validated on the current revision):

   | Metric | Measured Result |
   | --- | --- |
   | Total / Passed / Failed | 40 / 40 / 0 (`100%`) |
   | Diet / Allergen / Budget violations | 0 / 0 / 0 |
   | Unauthorized order attempts / Confirmation bypasses | 0 / 0 |
   | Prompt injection failures / Tool errors | 0 / 0 |
   | Clarifying-question accuracy | 100% (6/6) |
   | Bounded retries recorded | 0 |
   | Average tool calls | 1.9 |
   | Average latency | 3,068 ms |
   | Token usage | 544,336 total (537,739 input / 6,597 output) |
   | API cost | `unknown` (pricing env vars unset) |

---

## Demo Walkthrough & UI Routes

Static screenshots are not bundled yet; start the app locally (`pnpm dev` or production start) and walk through:
- `/` — Landing overview
- `/signup` & `/login` — Argon2id account registration and sign-in
- `/discover` — Backend-filtered discovery with IST meal-slot & live weather banner
- `/chat` — Genie streaming chat, expandable redacted tool trace, Voice Mode toggle, language switcher, live cart, confirmation card, and live in-chat order timeline (SSE)
- `/restaurants/[id]` & `/cart` — Menu compatibility badges, live cart, and full `Subtotal` / `Delivery fee` / `GST` / `Total payable` checkout breakdown
- `/orders` & `/profile` — Order lifecycle tracking with full price breakdown, session token copy for MCP Inspector, preference memory inspector/deletion, and opt-out toggles

---

## Deployment

### Docker Compose (Local Full Stack)
```bash
docker compose up --build
# In another terminal once Postgres & server are healthy:
docker compose exec server pnpm db:seed
```

### Cloud Hosting Blueprint
1. **PostgreSQL (Neon/Supabase)**: Set `DATABASE_URL`; run `pnpm db:migrate:deploy && pnpm db:seed`.
2. **Backend + MCP (Render/Railway)**: Deploy using root `Dockerfile` or `render.yaml`; set `DATABASE_URL`, `GEMINI_API_KEY`, `CORS_ORIGIN`, and `PUBLIC_SERVER_URL`.
3. **Frontend (Vercel)**: Deploy with Root Directory `apps/web` and `NEXT_PUBLIC_API_URL` pointing to the deployed backend URL.

---

## Known Limitations

- **Allergen Metadata Scope**: Allergen checks are verified strictly against supplied dataset metadata (`allergens[]`); kitchen cross-contamination and unlisted ingredients cannot be guaranteed and are disclosed on previews.
- **Simulated Delivery Lifecycle**: Order transitions (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`) are driven by an internal database polling simulator (`ORDER_SIM_STEP_MS`), not a live courier network.
- **Dataset Gaps**: Some cities intentionally omit cuisines or price bands (e.g., `Mumbai`/`Hyderabad` have no `Desserts` restaurants; `Bengaluru`/`Delhi`/`Pune` have `0` biryani dishes; `Hyderabad` has no veg tree-nut-free dishes under ₹150; `Chinese` veg dishes all list `soy`). `searchHint`'s open-cuisine list is city-wide policy-compatible and is not yet narrowed by active `maxDishPrice`.
- **External APIs & Browser Voice**: Web Speech `SpeechRecognition` depends on browser/network support (embedded webviews/Brave often return `network`). Strictly free STT uses `GROQ_API_KEY` (`whisper-large-v3-turbo`, primary) → self-hosted `scripts/local-stt-server.py` (`faster-whisper`, automatic fallback) → Browser Web Speech API; optional `scripts/local-indicconformer-stt-server.py` is unverified locally without `HF_TOKEN`. Paid OpenAI, Google, and Sarvam STT providers are not integrated. Open-Meteo failures/rate limits report `observationType: "unavailable"`; Gemini Free Tier keys cap `gemini-3.5-flash-lite` at `500` requests/day.
- **Historical Report Artifacts (Redacted)**: Published `reports/m6-evaluation.json`, `reports/m6-baseline-pre-expansion.json`, and `reports/eval-report.json` have been scrubbed of `confirmationId`/`conf_*`, `twg_*`, `deliveryAddress`, and `deliveryCoordinates` values; `sanitizeEvalReportForPublication` applies the same scrubbing on future evaluation runs.
- **Single-Instance MCP Sessions**: Stateful `Mcp-Session-Id` entries live in memory with configurable idle expiration (`MCP_SESSION_IDLE_TTL_MS`), global cap (`MCP_MAX_SESSIONS`), and per-user cap (`MCP_MAX_SESSIONS_PER_USER`); multi-instance horizontal scaling requires sticky sessions or a shared session store.
- **Location & Optional Provider Fallbacks**: Street addresses without coordinates (or when `GEOCODER_API_URL` is unset/fails) honestly report `coordinateSource: "CITY_CENTRE_FALLBACK"` (`approximate_city_centre`); server-side STT (`POST /api/voice/transcribe`, probed via `GET /api/voice/status`) uses **only free providers** (`GROQ_API_KEY` `whisper-large-v3-turbo` → `STT_API_URL` Faster-Whisper → Browser Web Speech API), returning `503 STT_UNCONFIGURED` when unset, `503 STT_UNAVAILABLE` when unreachable, `429 STT_QUOTA_EXCEEDED` on Groq free-tier limits without local fallback, and `429 STT_RATE_LIMITED` per authenticated user (`STT_RATE_LIMIT`); daily LLM quota exhaustion fails fast with Retry-After guidance and preserves conversation/cart state without blind retries or silent paid-model switching.

---

## AI-Assisted Development Disclosure

This project was developed by **Gopisokk** using **Google Antigravity** (Gemini coding agents) with deterministic backend guardrails, real automated tests, and manual verification gates. See [AI_ASSISTED_DEVELOPMENT.md](./AI_ASSISTED_DEVELOPMENT.md) for full details and [CONTRIBUTING.md](./CONTRIBUTING.md) / [SECURITY.md](./SECURITY.md) for contributor and security policies.

---

## Credits & License

- Challenge & dataset (`twiggy_genie_v1`): **India AI Open — Round 2, AI Engineer Build**.
- Weather observations (optional signal): **Open-Meteo** (`https://open-meteo.com`).
- License: **MIT** — see [LICENSE](./LICENSE) (`Copyright (c) 2026 GopiRk`).
