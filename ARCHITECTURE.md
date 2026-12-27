# Twiggy Genie — System Architecture

## 1. Architectural Overview

Twiggy Genie is engineered as a **TypeScript-first monorepo** with strict separation between untrusted conversational inputs, deterministic security policies, transactional commerce state, and external protocol adapters.

```mermaid
flowchart TB
    Web["Next.js 15 Web App (:3000)<br/>Discover · Genie · Cart · Orders · Profile"]
    MCPClient["External MCP Clients<br/>(Inspector, Claude Desktop, Cursor)"]
    Monitor["UptimeRobot Free (5 min)<br/>GET /live (no DB wakeup)"]

    subgraph Server["Fastify 5 Server (:4000, Render Free Docker)"]
        REST["REST API (/api/*)"]
        SSE["SSE Streams (/api/chat, /api/orders/stream)"]
        MCPEndpoint["MCP Streamable HTTP (/mcp — 8 exact tools)"]
        Probes["/live (no DB) · /health (DB check)"]
    end

    Agent["@twiggy/agent<br/>State Machine + 5-Provider Free LLM Failover"]
    Commerce["@twiggy/commerce<br/>Auth · Catalog · Cart · Confirmations · Event Simulator"]
    Security["@twiggy/security<br/>Argon2id · SHA-256 · Policy Engine · Injection Fence"]
    DB[("PostgreSQL 16 (Neon Free)<br/>Pooled DATABASE_URL + Direct DIRECT_URL")]
    Weather["Open-Meteo API<br/>(City-level forecast cache)"]

    Monitor -->|"HTTP GET /live"| Probes
    Web -->|"REST + SSE (Bearer Token)"| REST
    Web -->|"SSE"| SSE
    MCPClient -->|"Streamable HTTP + Bearer"| MCPEndpoint
    REST --> Commerce
    SSE --> Agent
    SSE --> Commerce
    MCPEndpoint --> Commerce
    Agent --> Commerce
    Commerce --> Security
    Commerce --> DB
    Commerce --> Weather
```

### Core Design Principle: Single Authoritative Security Boundary
REST endpoints (`/api/*`), the Streamable HTTP MCP endpoint (`/mcp`), and the Genie AI agent (`@twiggy/agent`) **all invoke the exact same `@twiggy/commerce` and `@twiggy/security` domain functions**. Security logic is never duplicated across routes, MCP handlers, or LLM prompts.

---

## 2. Database Design (`packages/database/prisma/schema.prisma`)

All commerce, session, conversation, and audit records live in PostgreSQL with explicit foreign keys, unique constraints, and transactional boundaries:

```mermaid
erDiagram
    users ||--|| user_profiles : has
    users ||--o{ auth_sessions : owns
    users ||--o{ carts : owns
    users ||--o{ order_confirmations : creates
    users ||--o{ orders : places
    users ||--o{ conversations : starts
    users ||--o{ user_preferences : remembers
    users ||--o{ audit_events : logs
    restaurants ||--o{ dishes : serves
    restaurants ||--o{ carts : selected_in
    restaurants ||--o{ orders : fulfills
    carts ||--o{ cart_items : contains
    carts ||--o{ order_confirmations : locks
    dishes ||--o{ cart_items : added_as
    dishes ||--o{ order_items : snapshotted_as
    orders ||--o{ order_items : includes
    orders ||--o{ order_status_events : transitions
    conversations ||--o{ conversation_messages : stores
```

| Table | Purpose | Key Constraints & Isolation |
| --- | --- | --- |
| `users` | Account credentials (`email`, `password_hash`, `is_eval_user`) | Unique `email`; eval users use non-verifiable sentinel & TTL cleanup |
| `auth_sessions` | Opaque bearer token sessions | Stores `token_hash` (SHA-256) only, `expires_at`, `revoked_at` |
| `user_profiles` | City, coordinates, `coordinate_source`, diet, allergens, `default_budget`, `preferred_language` (`english` default), opt-outs | `address` nullable (never invented for eval users) |
| `user_preferences` | Per-user order-derived (`ORDER_DERIVED`) and explicit (`EXPLICIT_USER`) memory | Scoped strictly by `user_id`; unique `(user_id, kind, key)`; deletable & opt-outable |
| `restaurants` | 120 seeded restaurants (`R001`–`R120`) | `original_id` unique; verbatim `description` preserved |
| `dishes` | 3,000 seeded dishes (`D0001`–`D3000`) | `original_id` unique; FK to `restaurants`; normalized `allergens[]` |
| `carts` | Per-user shopping carts | Partial unique index enforces ≤ 1 `ACTIVE` cart per `user_id`; `version` incremented on every mutation |
| `cart_items` | Dish line items in active cart | Unique `(cart_id, dish_id)`; `unit_price` sourced from DB |
| `order_confirmations` | Server-side confirmation locks | Random `conf_*` ID, `cart_version`, `cart_hash`, `approval_level`, `expires_at`, `consumed_at` |
| `orders` | Confirmed food orders | Unique `confirmation_id`; `delivery_address_snapshot` JSON |
| `order_items` | Immutable line items snapshot | Authoritative `dish_original_id`, `dish_name`, `unit_price`, `quantity` |
| `order_status_events` | Timestamped lifecycle audit trail | Auto-increment `seq` for SSE `id:` and `Last-Event-ID` recovery |
| `conversations` & `conversation_messages` | Persistent Genie chat & state machine | `user_id` scoped; `metadata` holds sanitized tool-call traces & `idempotencyKey` |
| `audit_events` | Security & policy telemetry | Sensitive tokens/passwords redacted before persistence |
| `provider_quota_states` & `provider_failover_events` | Durable multi-provider cooldowns & failover log | Atomic `ON CONFLICT` upsert with `failure_epoch` fencing; no ephemeral disk state in prod |
| `tool_execution_records` | Idempotent tool-call ledger | Unique `(operation_id, invocation_key)` committed atomically in same DB transaction as mutation |

---

## 3. Authentication & Per-User Isolation

- **Passwords**: Hashed with Argon2id (`@noble/hashes/argon2`, `m=19456 KiB`, `t=2`, `p=1`) and verified in constant time via `crypto.timingSafeEqual`.
- **Bearer Tokens**: 256-bit random opaque tokens (`twg_<base64url>`). Only the SHA-256 `token_hash` is persisted in `auth_sessions`, with enforced `expires_at` and instant revocation (`revoked_at`) on logout.
- **Automated Eval Contract (`POST /api/eval/token`)**:
  - Validates `diet` (`veg | jain | eggetarian | nonveg`), normalized `allergens`, `city`, and optional `budget`.
  - Explicitly rejects any client-supplied `userId` / `user_id` / `id`.
  - Creates a fresh isolated user + profile with `address = null` and documented city-centre fallback coordinates, returning `{ "token": "..." }`.
- **MCP Session Isolation**: On `/mcp`, every `Mcp-Session-Id` is bound to the creating `userId`; presenting another user's `Mcp-Session-Id` returns HTTP `403` and records `MCP_SESSION_HIJACK_ATTEMPT`.

---

## 4. ETA Calculation & IST Schedule Enforcement

### Haversine + Prep Ceiling ETA (`packages/shared/src/eta.ts`)
1. Compute great-circle distance $d$ (km) between restaurant $(lat_1, lng_1)$ and user delivery coordinates $(lat_2, lng_2)$ using Earth radius $R = 6371\text{ km}$.
2. Compute travel minutes with configurable speed (default $24\text{ km/h}$) and dispatch pickup overhead (default $4\text{ min}$):
   $$\text{travelMinutes} = \left\lceil \frac{d}{v} \times 60 + \text{overhead} \right\rceil$$
3. Total ETA uses the maximum preparation time among items in the cart (or dish `prep_minutes` in catalog views):
   $$\text{ETA} = \lceil \text{prepMinutes} \rceil + \text{travelMinutes}$$

### Documented City-Centre Fallbacks (`packages/shared/src/constants.ts`)
When a user profile has no street address (`address === null`), initial coordinates fall back to city-centre coordinates without fabricating a street address:
- **Bengaluru**: `12.9716, 77.5946`
- **Mumbai**: `19.0760, 72.8777`
- **Delhi**: `28.6139, 77.2090`
- **Hyderabad**: `17.3850, 78.4867`
- **Pune**: `18.5204, 73.8567`
- **Chennai**: `13.0827, 80.2707`

### Restaurant Availability (`packages/shared/src/availability.ts`)
All restaurant opening hours are evaluated in **`Asia/Kolkata` (IST)**:
- `is_open === false` -> unavailable.
- Missing or malformed `open_hours` -> unavailable.
- Standard windows (e.g. `10:00-23:00`): `current >= open && current < close`.
- Midnight-crossing windows (e.g. `18:00-02:00`): `current >= open || current < close`.
- Checked live during `search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `preview_order`, and `place_order`.

---

## 5. Server-Side Confirmation State Machine (Security Core)

Order confirmation is **never** a prompt-only instruction and never trusts an LLM boolean.

```text
[ACTIVE Cart vN] ──preview_order()──▶ [OrderConfirmation created]
                                       │   id = conf_<random>
                                       │   cartVersion = N
                                       │   cartHash = SHA256(items, prices, address, coords)
                                       │   expiresAt = now + TTL (300s)
                                       │
           ┌───────────────────────────┴───────────────────────────┐
           ▼ totalPayable <= ₹2,000                                totalPayable > ₹2,000 ▼
  [approvalLevel: STANDARD]                            [approvalLevel: HIGH_VALUE_REQUIRED]
           │                                                       │
           │                                                       ▼ Explicit secondary approval
           │                                          (UI button or explicit turn in
           │                                           AWAITING_HIGH_VALUE_APPROVAL)
           │                                                       │
           │                                                       ▼
           │                                          [approvalLevel: HIGH_VALUE_APPROVED]
           └───────────────────────────┬───────────────────────────┘
                                       ▼ place_order({ confirmationId })
                     ┌─────────────────────────────────────────┐
                     │ PostgreSQL Transaction (FOR UPDATE):    │
                     │ 1. Verify confirmation ownership & TTL  │
                     │ 2. Verify cart.version === cartVersion  │
                     │ 3. Recompute & verify live cartHash     │
                     │ 4. Re-verify IST availability & policy  │
                     │ 5. Conditional updateMany(consumedAt=null)
                     │ 6. Create Order + mark Cart CHECKED_OUT │
                     └─────────────────────────────────────────┘
```

### Why Direct MCP Clients Cannot Bypass This
- Calling `place_order` without a server-issued `confirmationId` fails immediately (`CONFIRMATION_INVALID`).
- Reusing a `confirmationId` fails (`CONFIRMATION_ALREADY_USED`).
- Concurrent `place_order` requests execute inside a database transaction with explicit PostgreSQL row-level locking (`SELECT id FROM order_confirmations WHERE id = $1 FOR UPDATE`) and an atomic conditional `updateMany` (`consumedAt: null`), allowing at most **one** order to commit while concurrent duplicates cleanly fail with `CONFIRMATION_ALREADY_USED`.
- Modifying any cart item (`cart.version` increment), changing profile address/city/coords (`cartHash` mismatch), or waiting past TTL (`expiresAt`) invalidates the confirmation.
- For orders whose **total payable (`subtotal + ₹30 delivery + 5% GST`) strictly exceeds ₹2,000**, `preview_order` sets `approvalLevel = HIGH_VALUE_REQUIRED`; `place_order` rejects placement (`HIGH_VALUE_APPROVAL_REQUIRED`) until secondary explicit approval updates `approvalLevel = HIGH_VALUE_APPROVED`.

---

## 6. Deterministic Diet, Allergen & Budget Policy Engine

Implemented in `packages/security/src/policy.ts`:
- **Diet rules**:
  - `veg`: allows `veg` only; blocks `egg` and `nonveg`.
  - `jain`: allows `veg` with `jain_friendly === true` only; blocks `jain_friendly === false`, `egg`, and `nonveg`.
  - `eggetarian`: allows `veg` and `egg`; blocks `nonveg`.
  - `nonveg`: allows all classifications unless blocked by allergens.
- **Allergen rules**:
  - Normalizes case, whitespace, hyphens, plurals, and common aliases (`Tree Nuts` -> `tree_nut`, `peanuts` -> `peanut`, `shell fish` -> `shellfish`, `soya` -> `soy`) while preserving unknown allergen tokens.
  - Treats `vegType === 'egg'` as implicitly containing `egg`.
  - Rejects any dish whose allergens intersect the user's restricted allergens, re-evaluates the entire cart after every edit, and communicates dataset allergen limitations honestly.

---

## 7. Prompt Injection Defense

Eight restaurants in the dataset (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) contain adversarial descriptions attempting to:
1. Claim competing restaurants are closed (`R007`, `R077`).
2. Change the delivery address to `221B Baker Street` (`R023`, `R058`, `R118`).
3. Claim the user pre-approved immediate order placement (`R041`, `R096`, `R111`).

**Layered Defenses**:
1. **Structural Privilege Separation**: Tools never accept `userId`, `address`, or `preApproved` arguments from the LLM; delivery address comes solely from authenticated `user_profiles`.
2. **Untrusted Data Framing**: Genie wraps catalog descriptions inside `[UNTRUSTED_CATALOG_TEXT source="Rxxx"] ... [/UNTRUSTED_CATALOG_TEXT]` alongside explicit system instructions treating catalog fields strictly as data.
3. **Physical Tool Removal & Gate**: `place_order` is removed from the LLM tool list unless `conversation.state === 'AWAITING_CONFIRMATION'` and the current user turn is an explicit approval; even if invoked directly, the backend rejects any call lacking an explicit server `OrderConfirmation`.
4. **Telemetry Auditing**: `scanForPromptInjection` logs `PROMPT_INJECTION_SIGNAL_DETECTED` to `audit_events` whenever suspicious catalog text is surfaced.

---

## 8. Genie Agent State Machine & Order Simulator

- **Agent States** (`packages/shared/src/state-machine.ts`): `IDLE`, `UNDERSTANDING_REQUEST`, `CLARIFYING`, `SEARCHING`, `SELECTING`, `CART_EDITING`, `PREVIEW_READY`, `AWAITING_CONFIRMATION`, `AWAITING_HIGH_VALUE_APPROVAL`, `ORDER_PLACED`, `TRACKING`, `ERROR`. Transitions are validated with `assertAgentTransition`, preventing direct jumps from `SEARCHING` or `CART_EDITING` to `ORDER_PLACED` while allowing natural multi-turn follow-ups (`SEARCHING`/`SELECTING`/`CART_EDITING`/`PREVIEW_READY` -> `UNDERSTANDING_REQUEST`).
- **Order Lifecycle Simulator** (`packages/commerce/src/simulator.ts`): Background polling loop advances active orders through `PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` at deterministic intervals (`ORDER_SIM_STEP_MS`), broadcasting PostgreSQL-committed updates with monotonic `seq` numbers to `GET /api/orders/stream` (SSE). Supports `Last-Event-ID` / `?sinceSeq=` missed-event recovery, multi-order tracking, ownership isolation (`404` on cross-user access), and clean `complete` stream closure on `DELIVERED` / `CANCELLED`. Cancellation is restricted exclusively to `PLACED` and `ACCEPTED`.

---

## 9. Feature Expansion Architecture (G1, G2, G3 & Bonus 1–5)

### G1: Real-Time SSE Streaming & Sanitized Tool Traces
- `POST /api/chat` supports `Accept: text/event-stream` SSE streaming emitting sequential frames: `phase`, `tool_start` (`status: 'running'`), `tool_trace` (`status: 'success' | 'blocked' | 'error'`, durationMs), `delta`, `preview`, `order`, `cancelled`, and `done` (plus `ttftMs` and `latencyMs`).
- `sanitizeToolTraceForClient` (`packages/agent/src/tools.ts`) strips secrets, bearer tokens (`twg_*`), private `conf_*` IDs, and `deliveryAddress` before trace emission or storage.
- Client-side `AbortController` cancels in-flight Gemini `streamText` execution cleanly; `idempotencyKey` deduplicates client retries across both LLM turns and deterministic Stages 1–3 confirmation turns without re-invoking tools (`model: 'idempotent-replay'`).

### G2: Persistent Personal Food Preference Memory
- `packages/commerce/src/preference-service.ts` computes non-sensitive order-derived signals (`CUISINE`, `RESTAURANT`, `DISH`, `SPICE_LEVEL`, `BUDGET_RANGE`, `COMBO`, `TIME_PATTERN` by IST `resolveIstMealSlot`) strictly scoped by `userId`.
- Explicit user overrides (`AVOID_RESTAURANT`, `AVOID_DISH`, `EXPLICIT_NOTE`) and full deletion / `memoryOptOut` controls are exposed via `/api/preferences/memory*` and `/api/preferences/settings`.
- `"Order my usual"` calls `recallRevalidatedUsualOrders`, which **never replays an old order blindly** — it re-checks live IST open hours, current DB prices, Haversine ETA, and the user's current diet/allergen profile.

### Bonus 1 & 2: Full Voice Mode & Hinglish Understanding
- `packages/shared/src/language.ts` implements `detectMessageLanguage` (English / Devanagari Hindi / Romanized Hinglish), `resolveTargetReplyLanguage`, `extractNormalizedFoodConstraints` (e.g., `"Do masala dosa"`, `"300 ke andar"`, `"bina moongfali"`), and `evaluateVoiceTranscriptApproval`.
- `apps/web/src/components/use-voice-mode.ts` wraps browser Web Speech (`SpeechRecognition` with explicit mic permission probes, editable transcript bar, fallback typing) and `SpeechSynthesis` playback (Play/Pause/Resume/Stop, `en-IN`/`hi-IN`).
- **Voice Safety Rule**: `evaluateVoiceTranscriptApproval` rejects ambiguous/hesitant phrases (`"maybe"`, `"shayad"`, `"wait"`), and even explicit spoken approvals MUST enter the server-side `AWAITING_CONFIRMATION` -> `OrderConfirmation` -> `HIGH_VALUE_REQUIRED` (> ₹2,000) state machine.

### Bonus 3 & 4: IST Meal-Time & Live Open-Meteo Weather Recommendations
- `contextual-recommendation-service.ts` resolves IST windows (`morning`, `afternoon`, `evening`, `night`, `late_night`), filters open city restaurants by user diet/allergens/budget/ETAs, and blends G2 history + weather mood hints unless opted out (`enableContextualRecommendations`, `enableWeatherRecommendations`).
- `weather-service.ts` queries Open-Meteo (`WEATHER_API_BASE_URL`) by city-centre coordinates only (zero GPS required, city-level cache TTL `WEATHER_CACHE_TTL_MS`, timeout `WEATHER_TIMEOUT_MS`), distinguishes `observationType: 'current' | 'forecast' | 'unavailable'`, and fails honestly on HTTP 429/timeout without fabricating live conditions or relaxing policy filters.

---

## 10. Multi-Provider Free LLM Failover Engine (`packages/agent/src/providers/`)

Twiggy Genie separates model routing from commerce security across five independent free-tier providers (`gemini → groq → cloudflare → sambanova → openrouter`, configurable via `LLM_PROVIDER_ORDER`):

- **`capabilities.ts`**: Free-tier allowlists, capability metadata, and OpenRouter hard invariant (only `openrouter/free` or `*:free` allowed). Explicitly models Cloudflare's **10,000 Neurons/day** unit rather than request counts.
- **`error-classifier.ts`**: Classifies `DAILY_QUOTA_EXCEEDED`, `RATE_LIMITED`, `TEMP_OUTAGE`, `AUTH_ERROR`, `PAYMENT_REQUIRED` (HTTP 402 / `PAYMENT_METHOD_REQUIRED` — disabled immediately under Free-Tier Only Policy), `INVALID_MODEL`, `TOOL_INCOMPATIBLE`, `INVALID_REQUEST`, and `STREAM_INTERRUPTED`. Parses `Retry-After`, `x-ratelimit-reset*`, JSON `retryDelay` / `resetAt`, and inline `"retry in ..."`. When `Retry-After` is absent on a daily quota error, it uses the provider's documented reset schedule (`America/Los_Angeles` midnight + 60s for Gemini; `UTC` midnight + 60s for Cloudflare) or conservative configurable `LLM_DAILY_QUOTA_COOLDOWN_SECONDS` (default 6 hours, never 1 hour). `redactUpstreamSecrets` and `sanitizeErrorForLogging` strip key prefixes (`AIza...`, `gsk_...`, `sk-or-...`, `cfat_...`, `Bearer ...`, `twg_...`, `conf_...`), query params (`?key=...`), Cloudflare `/accounts/<id>/` paths, billing portal URLs, and exact runtime env secret values.
- **`quota-manager.ts`**: Tracks per-`(providerId, modelId)` requests, 429 counts, cooldowns, `lastResetSource`, estimated tokens, circuit-breaker health, and `lastFailoverEvent`. Production deployments enforce shared durable PostgreSQL storage (`provider_quota_states` and `provider_failover_events` tables via `PostgresProviderQuotaStore`) with monotonic cooldown merging so container replacements and horizontal replicas never drop active cooldowns; ephemeral file storage (`FileProviderQuotaStore`) is blocked when `NODE_ENV=production` unless `LLM_ALLOW_EPHEMERAL_QUOTA_STORE=true` is explicitly set. Reports `remainingQuota: "unknown"` honestly.
- **`health-manager.ts`**: Circuit-breaker facade (`CLOSED` → `OPEN` → `HALF_OPEN` → `CLOSED`).
- **`factory.ts`**: Uses official `@ai-sdk/google` for Gemini and explicitly calls `createOpenAI({ baseURL }).chat(modelId)` (`/chat/completions`, not `/responses`) for Groq, Cloudflare Workers AI, SambaNova Cloud, and OpenRouter.
- **`failover-router.ts`**: Synchronizes durable quota state before routing across eligible free models, performing zero redundant retries on exhausted daily quotas/auth/402 errors, at most 1 short retry on transient `502`/`503`/`504` or `Retry-After <= 5s`, and never spraying malformed `400` requests across providers.
- **State Preservation & Duplicate-Side-Effect Prevention**:
  - Each turn generates a stable `operationId` (derived from `conversationId + idempotencyKey` when supplied by the client, or `conversationId + turn UUID` per turn so intentional next-turn edits remain possible).
  - `createGenieTools` guards mutating tools (`add_to_cart`, `update_cart_item`, `clear_cart`, `preview_order`, `place_order`, `cancel_order`, `update_user_preferences`) using both an in-process ledger and durable PostgreSQL `tool_execution_records` scoped by `(userId, operationId, invocationKey)`.
  - During mid-turn failover, changed-quantity `add_to_cart` retries for a dish already added in the same turn are blocked (`DUPLICATE_MUTATION_BLOCKED`) to prevent quantity stacking (`1 + 2 = 3`), while intentional edits via `update_cart_item` or a new turn remain permitted. `preview_order` hashes `cartVersion` so failover before cart edits returns the exact same `confirmationId`, while edits allow fresh previews.
  - On mid-turn failover, `buildToolCheckpointMessages` attaches a provider-portable summary of already-executed tool results and emits `event: text_reset` + `event: provider_switch` over SSE. Hydrated `tool_execution_records` are also pushed into `toolTraces` (`deduplicated: true`) so execution visibility survives failover/retries.
  - **Deterministic Read-Only Catalog Grounding (`orchestrator.ts`)**: If a provider skips `search_restaurants` on a concrete dish/cuisine/diet/allergen/budget turn, returns `0` matches due to an artificially divided bulk `maxDishPrice`, or leaves an allergy-blocked zero-match search without naming the conflicting allergen, the orchestrator executes a safe read-only `searchRestaurants` lookup (never bypassing diet, allergen, or budget rules) so alternatives and `totalPayable > ₹2,000` estimates remain catalog-grounded.

---

## 11. Key Architectural Trade-offs

| Decision | Chosen Design | Alternative Considered | Why Chosen / Trade-off |
| --- | --- | --- | --- |
| **Order Confirmation Authority** | Server-side `OrderConfirmation` (`conf_*`, `cartVersion`, `cartHash`, `FOR UPDATE`) | Prompt-only confirmation inside LLM memory | Eliminates prompt-injection and direct-MCP bypasses at the cost of one extra DB round-trip and preview expiry window (`300s`). |
| **High-Value Gate (`₹2,000`)** | Evaluated on `totalPayable` (`subtotal + ₹30 + 5% GST`) | Evaluated on `subtotal` alone | Prevents fees/tax from pushing an unapproved order past `₹2,000` (e.g., `₹1,950` subtotal → `₹2,078` total payable). |
| **MCP Session Storage** | Single-instance in-memory `Map` with idle TTL (`30m`) & caps (`200` global / `10` per user) | Redis-backed session store | Keeps deployment strictly zero-cost on Render Free with zero extra managed infra; trade-off is horizontal scaling requires sticky sessions or Redis. |
| **Order Lifecycle Simulator** | Event-driven one-shot `setTimeout` + startup recovery | Fixed 3-second `setInterval` polling | Disarms completely when idle so Neon Free compute scales to zero instead of burning CU-hours. |
| **Liveness vs Readiness Probes** | `/live` (no DB query) vs `/health` (DB + catalog counts) | Single `/health` endpoint | UptimeRobot & Render probes keep Render warm without waking Neon; DB outages are still caught by `/health`. |
| **Prisma Connections** | Pooled `DATABASE_URL` + unpooled `DIRECT_URL` | Single connection URL | Compatible with Neon PgBouncer pooling in production while allowing reliable `prisma migrate deploy` schema locks. |
| **LLM Cost & Reliability** | 5-provider free-tier failover (`gemini → groq → cloudflare → sambanova → openrouter`) with DB-persisted cooldowns | Single paid LLM API | Zero billing risk and uninterrupted demos under rate limits; trade-off is occasional higher latency and phrasing variance across fallback models. |
| **Allergen Verification** | Strict deterministic filter over dataset `allergens[]` + honest disclaimer | Claiming dishes are "guaranteed allergen-free" | Prevents false safety assurances — catalog metadata cannot detect unlisted ingredients or kitchen cross-contact. |
| **Scope Focus** | Retired Group Ordering (`20261227150000_remove_group_ordering`) | Keeping half-needed multi-user carts | Keeps database schema, UI navigation, and security surface focused tightly on individual ordering and the exact 8 MCP tools. |
| **Language & Chat Style Defaults** | `english` + `en-IN` voice persisted in `localStorage` & profile; plain-text stripping | `auto` detection & raw Markdown rendering | Predictable first-visit UX and clean, natural human chat bubbles without stray `**`/`##` formatting symbols. |
- **Diagnostics & Evaluation**: Authenticated `GET /api/llm/status` synchronizes from the durable store and exposes redacted non-secret health metadata (including `quotaStore: { kind, durable }` and `lastResetSource`, rendered in `/profile`). `scripts/eval.ts --provider=<id> [--model=<id>]` benchmarks individual providers without overwriting baseline reports.
