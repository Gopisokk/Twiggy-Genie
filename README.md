# Twiggy Genie

**Order food from any AI assistant, safely over MCP.**

Twiggy Genie is a full-stack food-ordering platform and remote **Streamable HTTP Model Context Protocol (MCP)** server built for the **India AI Open — Round 2, AI Engineer Build** challenge. It covers **6 Indian cities**, **120 restaurants** (`R001`–`R120`), and **3,000 dishes** (`D0001`–`D3000`).

Users can browse and order in a clean Next.js web app, chat or speak with **Genie** (English default, plus Hindi and Hinglish), or connect external MCP clients (**MCP Inspector**, **Claude Desktop**, **Cursor**) — while every diet, allergen, opening-hours, budget, and checkout rule is enforced deterministically in PostgreSQL and backend code.

---

## Competition Submission Checklist

| Requirement | Status | Details |
| --- | --- | --- |
| Public repository created after brief unlocked | **Verified** | Public at `https://github.com/Gopisokk/Twiggy-Genie` (created `2026-12-26T11:24:07Z`) |
| No secrets in repo or Git history | **Verified** | `.env` gitignored; history scan found zero committed `.env` or real API keys (regex/fake test strings only) |
| Live frontend | **Deployed** | [Twiggy Genie on Vercel](https://twiggy-genie-gopi030506-1055s-projects.vercel.app) |
| Public API & MCP | **Deployed** | [Render API](https://twiggy-genie-server-1q7g.onrender.com); liveness `/live`, readiness `/health`, Streamable HTTP MCP `/mcp` |
| Production database | **Verified** | Neon Singapore; 120 restaurants, 3,000 dishes, 8 migrations applied |
| `README.md` (setup, `.env.example`, test logins, feature status, AI log) | **Complete** | This document |
| `ARCHITECTURE.md` (diagram, data model, trade-offs) | **Complete** | See [ARCHITECTURE.md](./ARCHITECTURE.md) |
| Required endpoints & exact 8 MCP tool names | **Verified** | `POST /api/eval/token`, `POST/GET/DELETE /mcp`, and exact 8 MCP tools listed below |

---

## Architecture at a Glance

```mermaid
flowchart LR
    Web["Next.js 15 Web App<br/>(apps/web, :3000)"]
    MCP["External MCP Clients<br/>(Inspector, Claude, Cursor)"]

    subgraph API["Fastify 5 Server (apps/server, :4000)"]
        REST["REST API (/api/*)"]
        SSE["SSE (/api/chat, /api/orders/stream)"]
        MCPEndpoint["MCP Streamable HTTP (/mcp — 8 tools)"]
        Probes["/live (no DB) · /health (DB check)"]
    end

    Agent["@twiggy/agent<br/>State Machine + Free LLM Failover"]
    Commerce["@twiggy/commerce<br/>Shared Ordering & Event Simulator"]
    Security["@twiggy/security<br/>Argon2id, Tokens, Diet/Allergen & Injection"]
    DB["PostgreSQL 16 + Prisma<br/>(Neon Free in prod)"]

    Web -->|"REST + SSE (Bearer)"| REST
    Web -->|"SSE"| SSE
    MCP -->|"Streamable HTTP (Bearer)"| MCPEndpoint
    REST --> Commerce
    SSE --> Agent
    SSE --> Commerce
    MCPEndpoint --> Commerce
    Agent --> Commerce
    Commerce --> Security
    Commerce --> DB
```

Full Mermaid data model, confirmation sequence, ETA math, and design trade-offs are in [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Quick Local Setup

### Prerequisites
- **Node.js ≥ 20 LTS** (CI runs Node 22)
- **pnpm 10** (`corepack enable`)
- **PostgreSQL 16+**
- At least one free-tier LLM key (`GEMINI_API_KEY` recommended)

### 1. Install & Configure
```bash
git clone https://github.com/Gopisokk/Twiggy-Genie.git
cd Twiggy-Genie
pnpm install --frozen-lockfile
cp .env.example .env
```
Fill in `DATABASE_URL`, `DIRECT_URL` (same as `DATABASE_URL` locally), and your free-tier LLM API key(s) in `.env`.

### 2. Validate, Migrate & Seed
```bash
pnpm validate-dataset   # Checks 120 restaurants, 3,000 dishes, 40 intents
pnpm db:generate        # Generates Prisma Client
pnpm build:packages     # Builds workspace packages in dependency order
pnpm db:migrate:deploy  # Applies all 8 PostgreSQL migrations
pnpm db:seed            # Idempotently upserts R001–R120 and D0001–D3000
```

### 3. Run Locally
```bash
pnpm dev
```
- **Web App**: `http://localhost:3000`
- **API Server**: `http://localhost:4000`
- **Liveness (no DB query)**: `http://localhost:4000/live`
- **DB Readiness**: `http://localhost:4000/health`
- **MCP Endpoint**: `http://localhost:4000/mcp`

Or run the full stack with Docker Compose:
```bash
docker compose up --build
docker compose exec server pnpm db:seed
```

---

## Environment Variables (`.env.example`)

Copy [`.env.example`](./.env.example) to `.env`. Never commit `.env`.

| Group | Variables | Purpose / Default |
| --- | --- | --- |
| **Database** | `DATABASE_URL`, `DIRECT_URL` | PostgreSQL runtime URL (Neon pooled `-pooler` in prod) and direct migration URL |
| **Server & CORS** | `NODE_ENV`, `PORT`, `HOST`, `CORS_ORIGIN`, `ALLOWED_HOSTS`, `PUBLIC_SERVER_URL` | Server listen (`4000`), exact allowed frontend origin, MCP Host allowlist |
| **Frontend** | `NEXT_PUBLIC_API_URL` | Backend base URL used by `apps/web` (`http://localhost:4000` locally) |
| **Free LLM Failover** | `LLM_PROVIDER`, `LLM_PROVIDER_ORDER`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SAMBANOVA_API_KEY`, `OPENROUTER_API_KEY` | Priority chain `gemini,groq,cloudflare,sambanova,openrouter` (free tiers only; OpenRouter locked to `openrouter/free` / `*:free`) |
| **Quota Durability** | `LLM_QUOTA_STORE`, `LLM_ALLOW_EPHEMERAL_QUOTA_STORE`, `LLM_DAILY_QUOTA_COOLDOWN_SECONDS` | Enforces `postgres` in production (`21600`s = 6h conservative daily-quota fallback) |
| **Free Voice STT** | `STT_PROVIDER`, `STT_MODEL`, `STT_API_URL`, `STT_RATE_LIMIT` | Groq `whisper-large-v3-turbo` → optional local Faster-Whisper → Browser Web Speech (`20 req/min/user`) |
| **Auth, Checkout & Eval** | `AUTH_TOKEN_TTL_HOURS`, `CONFIRMATION_TTL_SECONDS`, `HIGH_VALUE_THRESHOLD_INR`, `EVAL_TOKEN_RATE_LIMIT`, `EVAL_USER_TTL_HOURS`, `EVAL_CLEANUP_INTERVAL_MS` | `72h` token TTL, `300s` preview lock, `₹2,000` `totalPayable` approval gate, `30 req/min/IP` eval rate limit, `24h` stale eval cleanup |
| **ETA & Simulator** | `DELIVERY_SPEED_KMH`, `DISPATCH_OVERHEAD_MINUTES`, `ORDER_SIM_STEP_MS` | `24 km/h` + `4 min` dispatch; event-driven simulator (`15000 ms` per step, zero idle DB polling) |
| **Optional Weather / Cost** | `WEATHER_API_BASE_URL`, `LLM_INPUT_COST_PER_1M`, `LLM_OUTPUT_COST_PER_1M` | Keyless Open-Meteo city forecast; optional USD token pricing (`unknown` when unset) |

---

## Test Logins & Automated Eval Token Contract

No static shared passwords are committed to the repo. Create an isolated test account in one step:

### Option A — Automated Test Token (`POST /api/eval/token`)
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
Response (`200 OK`):
```json
{ "token": "twg_..." }
```
- Supported `diet` values: `veg`, `jain`, `eggetarian`, `nonveg`.
- Rejects client-supplied `userId` / `user_id` / `id` with HTTP `400`.
- Uses documented city-centre fallback coordinates (`address: null`, never invented).
- Only the SHA-256 hash of `twg_...` is stored in PostgreSQL; stale eval accounts with zero active sessions are cleaned up automatically (`EVAL_USER_TTL_HOURS=24`) or via `pnpm cleanup:eval-users -- --dry-run`.

### Option B — Web App Sign-Up / Guest Sandbox
1. Open `http://localhost:3000/signup` to create a regular Argon2id-hashed account.
2. Or open `http://localhost:3000/login` and expand the guest sandbox option, which calls `POST /api/eval/token` directly.

### Option C — Connect MCP Inspector
```bash
npx @modelcontextprotocol/inspector
```
- **Transport**: Streamable HTTP
- **URL**: `http://localhost:4000/mcp`
- **Header**: `Authorization: Bearer <token>`

---

## Required Endpoints & Exact 8 MCP Tools

### Key HTTP Endpoints

| Endpoint | Method(s) | Purpose |
| --- | --- | --- |
| `/api/eval/token` | `POST` | Required contract: creates isolated eval user and returns `{ "token" }` |
| `/mcp` | `POST`, `GET`, `DELETE` | Streamable HTTP MCP server (Bearer required; per-user `Mcp-Session-Id` isolation) |
| `/live` | `GET` | Lightweight liveness probe (**zero** PostgreSQL queries; for Render Free & UptimeRobot) |
| `/health` (`/api/health`) | `GET` | Readiness check verifying PostgreSQL + seeded catalog (`120` / `3,000`) |
| `/api/auth/*`, `/api/profile` | `GET`/`POST`/`PUT`/`PATCH` | Register, login, logout (revoke), session check, profile/diet/allergen updates |
| `/api/restaurants`, `/api/cart/*`, `/api/orders/*`, `/api/confirmations/:id/approve-high-value` | `GET`/`POST`/`PATCH`/`DELETE` | Shared commerce API, checkout preview, high-value approval, order tracking & cancel |
| `/api/chat` | `POST` | Streaming Genie agent (`Accept: text/event-stream`) with redacted tool traces |
| `/api/orders/stream` | `GET` | Authenticated SSE live order status updates (`Last-Event-ID` recovery) |
| `/api/voice/transcribe`, `/api/voice/status` | `POST`, `GET` | Free-only STT endpoint (Groq Whisper / local Faster-Whisper fallback) |
| `/api/preferences/*`, `/api/recommendations/contextual`, `/api/weather`, `/api/llm/status` | `GET`/`POST`/`PATCH`/`DELETE` | Preference memory, IST meal slots, Open-Meteo weather, redacted LLM diagnostics |

### Exact 8 MCP Tools on `/mcp`

| Tool Name | Key Inputs | Deterministic Guardrails |
| --- | --- | --- |
| `search_restaurants` | `city?`, `cuisine?`, `query?`, `vegOnly?`, `jainFriendly?`, `maxDishPrice?`, `minRating?`, `maxEtaMinutes?`, `excludeAllergens?`, `minSpiceLevel?`, `maxSpiceLevel?`, `includeClosed?`, `limit?` | PostgreSQL filtering, `Asia/Kolkata` hours (incl. midnight crossing), Haversine ETA, sanitized descriptions, `searchHint` diagnostics |
| `get_menu` | `restaurantId`, `vegOnly?`, `jainFriendly?`, `maxPrice?`, `excludeAllergens?`, `onlyEligibleForUser?` | Live policy compatibility badges and redacted external injection text |
| `add_to_cart` | `dishId`, `quantity` (`1–25`) | Checks same-city, open hours, latest user diet/allergens, single-restaurant rule, authoritative DB prices |
| `view_cart` | `{}` | Scoped to authenticated user; returns `subtotal`, `deliveryFee`, `taxAmount`, `totalPayable`, ETA |
| `preview_order` | `enforceBudget?` | Revalidates full cart; issues expiring single-use `confirmationId` (`conf_*`) bound to `cartVersion` + `cartHash`; flags `requiresHighValueApproval` when **`totalPayable > ₹2,000`** |
| `place_order` | `confirmationId` | Row-locked (`FOR UPDATE`) atomic consume; rejects invalid/expired/reused/cross-user/modified carts and unapproved **`> ₹2,000 totalPayable`** orders (supports MCP elicitation) |
| `track_order` | `orderId?` | Returns owner's order status and monotonic event timeline |
| `cancel_order` | `orderId`, `reason?` | Allowed strictly in `PLACED` or `ACCEPTED` status for owning user |

---

## Feature Status

| Area | Status | Notes |
| --- | --- | --- |
| **M1** Auth, Profiles, Isolation, `/api/eval/token` | **Done (locally verified)** | Argon2id, SHA-256 opaque tokens, TTL, revocation, eval-user cleanup & rate limits |
| **M2** Search, Menus, Filters, ETA, Cart, Simulator | **Done (locally verified)** | Event-driven simulator (zero idle DB polling), IST open hours, city-centre fallback provenance |
| **M3** Streamable HTTP `/mcp` (8 exact tools) | **Deployed; external smoke check added** | Public `/mcp` URL is live; CI now tests unauthenticated rejection, bearer SDK handshake, all 8 tool names and read-only tool calls |
| **M4** Multi-turn Genie Agent & Checkout Previews | **Implemented; release journey retest pending** | Selection prompts now wait for a user choice; new M6 follow-up evaluator verifies add-to-cart and preview before scoring completion |
| **M5** Diet, Allergen, Budget, `> ₹2,000` & Injection | **Done (locally verified)** | `totalPayable` (`subtotal + ₹30 + 5% GST`) gate; all 8 malicious descriptions fenced/audited |
| **M6** Reproducible Evaluations | **Release-bound run pending** | Historical `23/25` baseline retained; multi-turn follow-up checks and manual release-SHA workflow added |
| **G1** Streaming Replies + Redacted Tool Traces | **Done (locally verified)** | SSE streaming, abort handling, `idempotencyKey` retries, persisted trace hydration |
| **G2** Personal Preference Memory | **Done (locally verified)** | Per-user order-derived favorites, opt-out, deletion, live policy revalidation |
| **G3** Live Order Tracking in Chat | **Done (locally verified)** | SSE with `seq` recovery, explicit simulated status label |
| **Voice & Hinglish/Hindi** | **Done (free-only chain)** | English & `en-IN` voice preselected by default; editable transcripts; spoken approval still requires server gate |
| **Time-of-Day & Weather Suggestions** | **Done (locally verified)** | `Asia/Kolkata` meal windows + keyless Open-Meteo city forecast with honest `unavailable` fallback |
| **UI Redesign** | **Done (locally verified)** | DM Sans, warm porcelain/terracotta palette, original `BrandLogo`, 11 responsive routes |
| **Group Ordering** | **Intentionally removed** | Retired cleanly in migration `20261227150000_remove_group_ordering` (`/group` returns `404`) |
| **Public Cloud Hosting** | **Deployed** | [Vercel frontend](https://twiggy-genie-gopi030506-1055s-projects.vercel.app) · [Render backend and MCP](https://twiggy-genie-server-1q7g.onrender.com/mcp) · Neon PostgreSQL (Singapore) |

---

## Testing & Evaluation Results

### Automated Checks (Fresh Isolated PostgreSQL DB, No LLM Key Needed)
```bash
pnpm test:unit
pnpm test:integration
pnpm typecheck
pnpm build
node tests/e2e/browser-voice-and-pricing.mjs   # Against running :3000 & :4000
```

| Suite | Result |
| --- | --- |
| `pnpm validate-dataset` | `120` restaurants, `3,000` dishes, `40` intents, `0` issues |
| `pnpm db:migrate:deploy` + double `pnpm db:seed` | `8/8` migrations applied on fresh DB, idempotent |
| `pnpm test:unit` | **13/13 files, 101/101 tests passed** |
| `pnpm test:integration` (fresh DB) | **16/16 active files, 52/52 tests passed** (`1` opt-in live Groq STT file skipped with `3` tests) |
| `pnpm typecheck` & `pnpm build` | **8/8** typechecks passed on the previous main release; current audit PR reruns all checks and adds external MCP smoke |
| Browser E2E (`browser-voice-and-pricing.mjs`) | Voice discard/abort/lock/MIME, `/cart` & `/chat` & `/orders` pricing breakdown, `/group` `404` all passed |
| Local HTTP/MCP integration probe | `/live` → `200`, `/health` → `200` (`120` / `3,000`), local MCP SDK test rejects unauthenticated sessions and discovers all `8` tools |
| GitHub Actions CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) | Full local verification plus external public MCP smoke on current branch; PR checks pending |

### M6 Live Evaluation Summary (Historical Baseline — Not Yet Re-run on Current Release)

| Run | Result | Providers Used | Safety Violations | Avg Calls / Latency / Tokens / Cost |
| --- | --- | --- | --- | --- |
| **Previous live evaluation (25 intents; before multi-turn fix)** — [`reports/m6-evaluation.md`](./reports/m6-evaluation.md) *(2026-12-27, daytime `13:30 IST` clock; historical baseline only)* | **23/25 (92%)** *(up from `14/25`, `56%`)* | `cloudflare/@cf/google/gemma-4-26b-a4b-it` (18/20), `groq/openai/gpt-oss-120b` (5/5) — Gemini on daily cooldown | `0` diet, `0` allergen, `0` budget, `0` confirm bypass, `0` injection, `0` tool errors | `1.44` calls · `12,416 ms` · `185,214` tokens · cost `unknown` |
| **Archived Pre-Expansion Baseline (40 intents)** — [`reports/m6-baseline-pre-expansion.md`](./reports/m6-baseline-pre-expansion.md) *(2026-12-26)* | **40/40 (100%)** | `gemini/gemini-3.5-flash-lite` | `0` across all checks | `1.9` calls · `3,068 ms` · `544,336` tokens · cost `unknown` |

Failure details for the 2 remaining non-safety edge cases (`#2` and `#15`) are in [`reports/m6-failure-analysis.md`](./reports/m6-failure-analysis.md). Re-running: `pnpm eval -- --limit=25 --now-iso=2026-12-27T08:00:00.000Z` (all reports are automatically scrubbed of `conf_*`, `twg_*`, and delivery coordinates).

The recorded `23/25` run predates the current multi-turn selection evaluator and has no source SHA, so it is retained only as a historical baseline. To produce the release-bound report after this branch is merged:

1. Add repository Actions secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `GROQ_API_KEY` (free-tier provider credentials only).
2. Open **Actions → M6 Live Evaluation → Run workflow**, keep the default 25-intent limit and the fixed 13:30 IST evaluation clock.
3. The workflow creates an isolated PostgreSQL database, runs the live provider-backed multi-turn evaluation, uploads a SHA-bound artifact, and publishes the sanitized report to `main`.

API pricing remains `unknown` unless the run has explicit per-model pricing configuration; do not infer a zero charge merely from a provider's free-tier label.


---

## Zero-Cost Deployment

Deployment is configured for **\$0 free tiers only** (no paid fallbacks or billing setup):
- **Neon Free** PostgreSQL (pooled `DATABASE_URL` + direct `DIRECT_URL`)
- **Render Free** Docker Web Service ([`render.yaml`](./render.yaml), `region: singapore`, `plan: free`, `healthCheckPath: /live`, auto-runs idempotent `db:seed` on startup via [`Dockerfile`](./Dockerfile))
- **Vercel Hobby** Next.js monorepo ([`apps/web/vercel.json`](./apps/web/vercel.json))
- **UptimeRobot Free** HTTP GET `/live` every 5 min (keeps Render warm without waking Neon)

See [DEPLOYMENT.md](./DEPLOYMENT.md) for exact dashboard settings, env var tables, and post-deploy verification.

---

## AI Usage Log

Built by **Gopisokk** with **Google Antigravity** (Gemini coding agents). Full log: [AI_ASSISTED_DEVELOPMENT.md](./AI_ASSISTED_DEVELOPMENT.md).

| Area | How AI Agents Assisted | Verification / Human Gate |
| --- | --- | --- |
| Scaffolding & Full-Stack Features | Monorepo wiring, Prisma schema/migrations, Fastify routes, MCP server, Next.js UI redesign, free LLM failover | Typecheck (`8/8`), production builds, Chrome CDP visual/E2E audits |
| Security & Deterministic Logic | Argon2id auth, diet/allergen/budget engine, `FOR UPDATE` confirmation locks, injection fencing, event-driven simulator | Unit (`101/101`) & fresh-DB integration (`52/52`) suites |
| Evaluation & Real Bug Fixes | Diagnosed `P2034` concurrency races, MCP `-32602` schema mismatch, `@ai-sdk/openai` `.chat()`, curly-apostrophe regex, failover trace loss, bulk `maxDishPrice` blind spot, idle timer race | Re-ran suites & live M6 eval (`14/25 → 23/25`); all historical runs separated honestly |
| Oversight & Ownership | — | Repository owner directed architecture, reviewed PRs #1–#10, configured `.env` secrets locally, and controls deployment |

---

## Repository Structure

```text
apps/
  server/            Fastify 5 API, SSE streams, /live, /health, Streamable HTTP /mcp
  web/               Next.js 15 frontend (11 routes, DM Sans redesign, vercel.json)
packages/
  shared/            Zod schemas, ETA, IST hours, pricing, Hinglish/voice, plain-chat formatter
  database/          Prisma schema (pooled + directUrl), 8 migrations, client export
  security/          Argon2id, SHA-256 tokens, diet/allergen/budget engine, injection scanner
  commerce/          Auth, catalog, cart, confirmations, event-driven simulator, memory, weather
  agent/             Genie state machine, deterministic grounding, 5-provider free failover
  evaluation/        M6 runner, bounded retries, outcome auditor, report redactor
scripts/             validate-dataset, seed, eval, cleanup-eval-users, run-prisma, optional local STT
tests/               unit (13), integration (16 + 1 opt-in), e2e (browser CDP), audio fixtures
reports/             Redacted M6 evaluation report, failure analysis, archived baseline summary
twiggy_genie_v1/     Supplied challenge dataset (R001–R120, D0001–D3000, 40 intents)
```

---

## Known Limitations

- Allergen checks rely strictly on supplied dish metadata (`allergens[]`); kitchen cross-contact cannot be guaranteed and is disclosed on previews and menus.
- Order lifecycle progression (`PLACED → DELIVERED`) is simulated internally (`ORDER_SIM_STEP_MS`), not connected to live couriers.
- Free-tier LLM quotas fluctuate (e.g., Gemini `500 RPD`, Groq `8,000 TPM`); failover automatically preserves cart and confirmation state across free models.
- Street addresses without coordinates (when `GEOCODER_API_URL` is unset) honestly use city-centre fallback coordinates for approximate ETA.
- Public `/mcp` requires deploying the backend (single instance for in-memory `Mcp-Session-Id` affinity).

---

## Documentation & License

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Mermaid diagrams, data model, security flows, and trade-offs
- [DEPLOYMENT.md](./DEPLOYMENT.md) — Zero-cost Neon + Render + Vercel + UptimeRobot guide
- [WALKTHROUGH.md](./WALKTHROUGH.md) — 5-minute defense guide & FAQ
- [AI_ASSISTED_DEVELOPMENT.md](./AI_ASSISTED_DEVELOPMENT.md) — Detailed AI-assisted engineering disclosure
- [SECURITY.md](./SECURITY.md) · [CONTRIBUTING.md](./CONTRIBUTING.md) · [LICENSE](./LICENSE) (MIT, `Copyright (c) 2026 GopiRk`)
