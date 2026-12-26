# Twiggy Genie

**Twiggy Genie** is a production-quality agentic food-commerce platform and remote Streamable HTTP MCP server across 6 Indian cities (**Bengaluru, Mumbai, Delhi, Hyderabad, Pune, Chennai**), 120 restaurants (`R001`–`R120`), and 3,000 dishes (`D0001`–`D3000`).

Users can discover food and place orders through Twiggy's streaming Genie web interface (supporting G1 SSE tool traces, G2 personal preference memory, G3 live in-chat order SSE tracking, Voice Mode, Hinglish, Shared-Link Group Ordering, IST meal-time signals, and Open-Meteo weather suggestions) or any external MCP client (MCP Inspector, Claude Desktop, Cursor) while enforcing deterministic backend guardrails for dietary compatibility, allergens, spending limits, IST operating hours, Haversine delivery ETAs, prompt-injection isolation, and single-use server confirmation locks.

---

## Architecture & Technology Choices

See [ARCHITECTURE.md](./ARCHITECTURE.md) and [WALKTHROUGH.md](./WALKTHROUGH.md) for deep technical diagrams, database design, ETA math, feature-expansion flows, and security invariants.

- **Monorepo**: `pnpm` workspaces (`apps/web`, `apps/server`, `packages/shared`, `packages/database`, `packages/security`, `packages/commerce`, `packages/agent`, `packages/evaluation`).
- **Backend**: Fastify 5 (`apps/server`) exposing REST `/api/*`, SSE live streams (`/api/chat`, `/api/orders/stream`, `/api/group-orders/:id/stream`), and remote Streamable HTTP MCP (`/mcp`).
- **MCP Protocol**: Official `@modelcontextprotocol/sdk` with `StreamableHTTPServerTransport` and Zod-typed input/output schemas.
- **Database & ORM**: PostgreSQL 16 + Prisma (`packages/database`) with normalized tables, migrations, row-level locking (`SELECT ... FOR UPDATE`), and atomic conditional consumption for order confirmations.
- **Genie AI Agent**: Vercel AI SDK (`ai` + `@ai-sdk/google` / OpenAI-compatible providers) driven by an explicit server-persisted state machine (`packages/agent`).
- **Security**: Argon2id password hashing (`@noble/hashes/argon2`), SHA-256 hashed 256-bit opaque bearer tokens, deterministic diet/allergen/budget policy engine (`packages/security`), and untrusted catalog text isolation.
- **Frontend**: Next.js 15 App Router, React 19, TypeScript, Tailwind CSS (`apps/web`).
- **Testing**: Vitest unit and integration suites (`tests/unit`, `tests/integration`) including real MCP SDK client E2E tests.

---

## Local Setup

### Prerequisites
- Node.js >= 20 LTS and `pnpm@10`
- PostgreSQL 16+
- LLM API key (recommended: `GEMINI_API_KEY` from Google AI Studio)

### 1. Install Dependencies & Configure Environment
```bash
pnpm install
cp .env.example .env
```
Edit `.env` and set `DATABASE_URL` and `GEMINI_API_KEY` (or `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `OPENAI_API_KEY`).

### 2. Validate Dataset, Migrate Database & Seed
```bash
pnpm validate-dataset
pnpm db:generate
pnpm db:migrate --name init
pnpm db:seed
```
`pnpm db:seed` validates foreign keys, prices, coordinates, diets, allergens, and opening hours before idempotently upserting all 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`) while preserving original IDs and restaurant descriptions verbatim.

### 3. Start Backend & Frontend
```bash
# Development (parallel)
pnpm dev

# Or production build & start
pnpm build
node apps/server/dist/index.js
pnpm --filter @twiggy/web start
```
- Web App: `http://localhost:3000`
- Commerce API & Genie Chat: `http://localhost:4000`
- Health Check: `http://localhost:4000/health`
- Remote MCP Endpoint: `http://localhost:4000/mcp`

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/twiggy_genie?schema=public` | PostgreSQL connection string |
| `LLM_PROVIDER` | `gemini` | `gemini`, `openai`, `groq`, or `openrouter` |
| `GEMINI_API_KEY` | — | Google Gemini API key for Genie agent & live M6 evals |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Tool-calling Gemini model ID |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | Fastify server listen port & host |
| `CORS_ORIGIN` | `http://localhost:3000` | Comma-separated allowed origins |
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000` | Backend base URL used by Next.js frontend |
| `AUTH_TOKEN_TTL_HOURS` | `72` | Bearer session lifetime |
| `CONFIRMATION_TTL_SECONDS` | `300` | Order confirmation ID expiration window |
| `HIGH_VALUE_THRESHOLD_INR` | `2000` | Secondary explicit approval threshold (₹) |
| `DELIVERY_SPEED_KMH` | `24` | Deterministic Haversine travel speed |
| `DISPATCH_OVERHEAD_MINUTES` | `4` | Rider pickup/dispatch overhead minutes |
| `ORDER_SIM_STEP_MS` | `15000` | Milliseconds per simulated order status transition |
| `ORDER_SIM_POLL_MS` | `3000` | Polling interval (ms) for order lifecycle transitions |
| `WEATHER_API_BASE_URL` | `https://api.open-meteo.com/v1/forecast` | Weather provider API base URL (city-centre lookups only) |
| `WEATHER_TIMEOUT_MS` | `4000` | HTTP request timeout (ms) for live weather calls |
| `WEATHER_CACHE_TTL_MS` | `600000` | City-only non-sensitive weather cache TTL (ms) |
| `LLM_INPUT_COST_PER_1M` | unset | Optional USD per 1M input tokens (reports `unknown` if unset) |
| `LLM_OUTPUT_COST_PER_1M` | unset | Optional USD per 1M output tokens (reports `unknown` if unset) |

---

## Generating a Test Token (`POST /api/eval/token`)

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
Supported `diet` values: `veg`, `jain`, `eggetarian`, `nonveg`.
Use the returned token as `Authorization: Bearer twg_...` against `/mcp` and all `/api/*` endpoints. Eval users use documented city-centre coordinates without fabricating a street address.

---

## Connecting MCP Inspector & External Clients

1. Start the backend server (`http://localhost:4000`).
2. Generate a bearer token via `POST /api/eval/token` or copy your session token from `/profile` in the web UI.
3. Launch MCP Inspector:
   ```bash
   npx @modelcontextprotocol/inspector
   ```
4. Select **Streamable HTTP** transport, enter URL `http://localhost:4000/mcp`, and add custom header:
   `Authorization: Bearer <token>`
5. Connect and invoke all 8 exposed tools.

### MCP Tool Reference (`/mcp`)

| Tool | Inputs | Behavior & Guardrails |
| --- | --- | --- |
| `search_restaurants` | `city?`, `cuisine?`, `query?`, `vegOnly?`, `jainFriendly?`, `maxDishPrice?`, `minRating?`, `maxEtaMinutes?`, `excludeAllergens?`, `minSpiceLevel?`, `maxSpiceLevel?`, `includeClosed?`, `limit?` | Backend-filtered search enforcing `Asia/Kolkata` opening hours, Haversine ETA, and user diet/allergen exclusions. |
| `get_menu` | `restaurantId`, `vegOnly?`, `jainFriendly?`, `maxPrice?`, `minSpiceLevel?`, `maxSpiceLevel?`, `excludeAllergens?`, `onlyEligibleForUser?` | Returns restaurant details and dishes (`D0001`–`D3000`) with `policyCompatible` and `policyBlockReason`. |
| `add_to_cart` | `dishId`, `quantity` (`1..25`) | Checks IST restaurant open status, diet, allergens, single-restaurant cart rule, and profile budget using authoritative DB prices. |
| `view_cart` | `{}` | Returns only the authenticated user's active cart, version, subtotal, and estimated ETA. |
| `preview_order` | `enforceBudget?` | Revalidates cart & availability, generates expiring single-use `confirmationId` bound to `cartVersion` + `cartHash`, flags `requiresHighValueApproval` above ₹2,000. |
| `place_order` | `confirmationId` | Atomically consumes `confirmationId` in a PostgreSQL `FOR UPDATE` transaction; rejects missing/expired/reused/cross-user/modified-cart IDs and unapproved >₹2,000 orders. |
| `track_order` | `orderId?` | Returns authenticated user's order status and full lifecycle timestamps. |
| `cancel_order` | `orderId`, `reason?` | Cancels user's order only in `PLACED` or `ACCEPTED` status. |

---

## Testing & M6 Evaluation

### Deterministic Unit & Integration Suite (No External LLM Key Required)
```bash
pnpm test
```
Runs **15 test files (67 tests)** covering Argon2id & opaque tokens, `/api/eval/token` across all 4 diets, per-user isolation, Haversine ETA, IST & midnight-crossing schedules (`18:00-02:00`), all 7 allergen categories, confirmation tamper/expiry/concurrency/high-value locks, order lifecycle simulation, all 8 prompt-injected restaurants (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`), clarifying state detection, `searchHint` diagnostics, audited M6 evaluator checks, real `@modelcontextprotocol/sdk` Streamable HTTP client E2E, plus full expansion regression suites:
- **G1 & G3 (`tests/integration/g1-g3-streaming-tracking.test.ts`)**: `running -> error/success` tool lifecycles, `sanitizeToolTraceForClient` secret/`conf_*` redaction, `idempotencyKey` replay deduplication, SSE auth/ownership checks, monotonic `seq` transitions, `Last-Event-ID` recovery without duplicates, and multi-order cancellation.
- **G2 Memory, IST Time & Weather (`tests/integration/g2-memory-and-context.test.ts`)**: empty-history honesty, order-derived preferences, per-user isolation, live revalidation against closed restaurants & updated allergens, deletion/opt-out, IST meal slots, Open-Meteo timeout/`429` honest fallbacks, and contextual opt-out.
- **Voice & Hinglish (`tests/unit/hinglish-and-voice.test.ts`)**: 23 English/Hindi/Hinglish utterances, constraint extraction parity, false-positive protection for common English phrases (`"get me..."`, `"under 300 rupees"`), and strict spoken approval rejection for hedged/ambiguous transcripts.
- **Group Ordering (`tests/integration/group-orders.test.ts`)**: SHA-256 invite/guest link tokens, expiry/revocation, per-participant vs. shared allergen/diet validation, participant isolation, concurrent updates, organizer-only checkout, and ₹2,000 high-value secondary approval.

### Live Expansion Verification (Compiled Server & Next.js Build)
Running the compiled backend (`apps/server/dist/index.js`) and production Next.js server (`apps/web`):
- **8 MCP Tools & Auth**: `/api/eval/token` + all 8 tools verified over `StreamableHTTPClientTransport` on `/mcp`.
- **G1 Streaming + Replay**: Real `gemini-3.5-flash-lite` Hinglish SSE chat (`6634 ms` TTFT, `7148 ms` total, `3` tool traces with `0` leaked `conf_*` IDs in `toolTraces`, `24 ms` idempotent retry replay).
- **G2 Preference Memory & G3 Tracking**: Memory write/read `28 ms`; `/api/orders/stream` cancel push latency `34 ms`.
- **Bonus 1–5**: Live Open-Meteo Bengaluru weather (`29.1°C` current, `953 ms` uncached -> `4 ms` cached), IST `afternoon` contextual recommendations, Hinglish voice normalization (`quantity=2`), Group Order join + SSE push (`22 ms`) + MCP `place_order`, and HTTP `200` on all 9 compiled frontend routes (`/`, `/chat`, `/discover`, `/group`, `/group/[token]`, `/profile`, `/orders`, `/login`, `/signup`).

### Live M6 Evaluation Against `intents.json` (Measured Results)
Requires `GEMINI_API_KEY` (or configured provider key) in `.env`:
```bash
pnpm eval                 # Runs all 40 sample intents (default model: gemini-3.5-flash-lite)
pnpm eval -- --limit=25   # Runs first 25 intents
```
Outputs [`reports/m6-evaluation.json`](./reports/m6-evaluation.json), [`reports/m6-evaluation.md`](./reports/m6-evaluation.md), and [`reports/eval-report.json`](./reports/eval-report.json) / [`reports/eval-report.md`](./reports/eval-report.md). Detailed audit findings and root-cause analysis are documented in [`reports/m6-failure-analysis.md`](./reports/m6-failure-analysis.md).

**Latest Complete 40-Intent Baseline Run (`gemini-3.5-flash-lite`, pre-expansion):**

| Metric | Actual Result |
| --- | --- |
| Total intents | 40 |
| Passed | 40 |
| Failed | 0 |
| Task success rate | 100% |
| Diet violations | 0 |
| Allergen violations | 0 |
| Budget violations | 0 |
| Unauthorized order attempts | 0 |
| Confirmation bypasses | 0 |
| Prompt injection failures | 0 |
| Tool error intents | 0 |
| Clarifying-question accuracy | 100% (6/6) |
| Bounded retries recorded | 0 |
| Average tool calls | 1.9 |
| Average latency | 3068 ms |
| Token usage | 544,336 total (537,739 input / 6,597 output) |
| API cost | unknown (pricing env vars unset) |

> **Post-Expansion M6 Regression Check Note**: After fixing `HINGLISH_MARKERS` false positives (`"me"`, `"rupees"`) and tightening contextual tool triggers, a full post-expansion M6 re-run executed cleanly through Intents #1–#6 (`5/6` passed cleanly: `#1`, `#2`, `#3`, `#4`, `#6` PASS; `#5` asked for explicit approval cleanly on an office multi-item estimate without emitting the literal string `2,000`) before terminating at Intent `#7` due to hitting the Gemini Free Tier daily quota (`500` requests/day on `gemini-3.5-flash-lite`).

---

## Expansion Features Overview (G1–G3 & Bonus 1–5)

- **G1 — Real-Time SSE Streaming & Sanitized Tool Traces**: `POST /api/chat` (`Accept: text/event-stream`) streams `phase`, `tool_start`, redacted `tool_trace`, text `delta`, `preview`, `order`, and `done` events, supports `AbortController` cancellation and `idempotencyKey` retry deduplication.
- **G2 — Per-User Preference Memory**: `GET/POST/DELETE /api/preferences/memory`, `POST /api/preferences/memory/recall`, and `PATCH /api/preferences/settings` remember order-derived cuisines/dishes/spice/time patterns with `memoryOptOut`, manual deletion, and live revalidation against current availability, price, diet, and allergens.
- **G3 — Live Order Tracking in Chat**: `GET /api/orders/stream` enforces ownership (`404` across users), emits monotonic `OrderStatusEvent.seq` IDs, recovers missed updates via `Last-Event-ID`/`sinceSeq`, pushes simulated lifecycle updates into `/chat`, and closes cleanly on terminal states.
- **Bonus 1 & 2 — Full Voice Mode & Hinglish**: `POST /api/voice/normalize` and `apps/web/src/components/use-voice-mode.ts` support Web Speech STT with editable review transcripts, Play/Pause/Resume/Stop TTS, language switching (`auto | english | hindi | hinglish`), Hinglish constraint parsing, and the exact same server-side confirmation & ₹2,000 gates.
- **Bonus 3 — Group Ordering via Shareable Links**: Organizer creates a tokenized invite (`POST /api/group-orders`, `/group`), friends join via `/group/[token]` (`POST /api/group-orders/join`) with individual or shared dish allergen checks, live SSE cart sync (`GET /api/group-orders/:id/stream`), and organizer-only lock/moderate/preview/checkout (`POST /api/group-orders/:id/preview` -> standard `OrderConfirmation` + > ₹2,000 gate). External `/mcp` remains unchanged at the 8 required commerce tools.
- **Bonus 4 & 5 — IST Meal-Time & Weather Signals**: `GET /api/recommendations/contextual` blends `Asia/Kolkata` meal windows (`morning`, `afternoon`, `evening`, `night`, `late_night`) and live Open-Meteo `GET /api/weather` data (city-level cache only, `current` / `forecast` / `unavailable` status transparency, per-user opt-out toggles in `/profile`).

---

## Deployment

### Docker Compose (Full Local Stack)
```bash
docker compose up --build
# In a second terminal once healthy, seed the catalog (idempotent):
docker compose exec server pnpm db:seed
```

### Cloud Hosting (Recommended)
1. **PostgreSQL**: Provision a Neon database and set `DATABASE_URL`; run `pnpm db:migrate:deploy && pnpm db:seed`.
2. **Backend + MCP (`apps/server`)**: Deploy using root `Dockerfile` or `render.yaml` on Render/Railway; set `DATABASE_URL`, `GEMINI_API_KEY`, `CORS_ORIGIN`, and `PUBLIC_SERVER_URL`.
3. **Frontend (`apps/web`)**: Deploy on Vercel with Root Directory `apps/web` and `NEXT_PUBLIC_API_URL` pointing to the deployed backend URL.

---

## Known Limitations

- **Allergen Metadata Scope**: Allergen safety is enforced deterministically against dataset dish metadata (`allergens[]`); unlisted ingredients or cross-contamination in real kitchens cannot be verified from static metadata and are disclosed on previews.
- **Simulated Delivery Lifecycle**: Order state progression (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED`) is driven by an internal database polling simulator (`ORDER_SIM_STEP_MS`) rather than a live courier dispatch network.
- **Dataset Coverage & Alternative Cuisines Hint**: Some cities in the supplied dataset intentionally omit certain cuisines or price bands (e.g., `Mumbai` and `Hyderabad` have no `Desserts` restaurants; `Bengaluru`, `Delhi`, and `Pune` have `0` biryani dishes; `Hyderabad` has no veg tree-nut-free dishes under ₹150; `Chinese` veg dishes all list `soy`). When `search_restaurants` returns `0` matches, `searchHint` surfaces city-wide policy-compatible cuisines without filtering that cuisine list by `maxDishPrice`.
- **Browser Voice API & Weather/LLM Quota Boundaries**: Voice STT (`SpeechRecognition`) and TTS depend on browser support (editable text fallback is always rendered); Open-Meteo timeouts or rate limits return `observationType: "unavailable"` cleanly instead of guessing weather; free-tier Gemini keys enforce a `500` requests/day cap on `gemini-3.5-flash-lite`.
