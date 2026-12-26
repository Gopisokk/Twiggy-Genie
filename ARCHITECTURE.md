# Twiggy Genie — System Architecture

## 1. Architectural Overview

Twiggy Genie is engineered as a **TypeScript-first monorepo** with strict separation between untrusted conversational inputs, deterministic security policies, transactional commerce state, and external protocol adapters.

```text
                ┌───────────────────────────┐
                │   Next.js Web App (:3000) │
                │  Discover / Genie / Cart  │
                └─────────────┬─────────────┘
                              │ REST + SSE (Bearer Token)
┌───────────────────────┐     ▼
│ External MCP Clients  │   ┌──────────────────────────────────────────┐
│ (Inspector, Claude,   ├──▶│ Fastify API & Streamable HTTP Server     │
│  Cursor) via /mcp     │   │ (:4000)                                  │
└───────────────────────┘   │  ├── REST Routes (/api/*)                │
                            │  ├── MCP Transport (/mcp)                │
                            │  └── Genie Streaming Agent (/api/chat)   │
                            └───────────────┬──────────────────────────┘
                                            │ Calls shared services
          ┌─────────────────────────────────┼─────────────────────────────────┐
          ▼                                 ▼                                 ▼
┌────────────────────┐           ┌────────────────────┐           ┌────────────────────┐
│  @twiggy/agent     │──────────▶│ @twiggy/commerce   │◀──────────│ @twiggy/security   │
│  State Machine +   │           │ Auth, Catalog,     │           │ Argon2id, SHA-256, │
│  Vercel AI SDK     │           │ Cart, Confirmation │           │ Diet/Allergen/     │
│  Tool Orchestrator │           │ & Order Simulator  │           │ Budget & Injection │
└────────────────────┘           └─────────┬──────────┘           └────────────────────┘
                                           │
                                           ▼
                                ┌────────────────────┐
                                │ @twiggy/database   │
                                │ Prisma + PostgreSQL│
                                └────────────────────┘
```

### Core Design Principle: Single Authoritative Security Boundary
REST endpoints (`/api/*`), the Streamable HTTP MCP endpoint (`/mcp`), and the Genie AI agent (`@twiggy/agent`) **all invoke the exact same `@twiggy/commerce` and `@twiggy/security` domain functions**. Security logic is never duplicated across routes, MCP handlers, or LLM prompts.

---

## 2. Database Design (`packages/database/prisma/schema.prisma`)

All commerce, session, conversation, and audit records live in PostgreSQL with explicit foreign keys, unique constraints, and transactional boundaries:

| Table | Purpose | Key Constraints & Isolation |
| --- | --- | --- |
| `users` | Account credentials (`email`, `password_hash`) | Unique `email`; eval users use non-verifiable sentinel |
| `auth_sessions` | Opaque bearer token sessions | Stores `token_hash` (SHA-256) only, `expires_at`, `revoked_at` |
| `user_profiles` | City, coordinates, diet, allergens, `default_budget` | `address` nullable (never invented for eval users) |
| `restaurants` | 120 seeded restaurants (`R001`–`R120`) | `original_id` unique; verbatim `description` preserved |
| `dishes` | 3,000 seeded dishes (`D0001`–`D3000`) | `original_id` unique; FK to `restaurants`; normalized `allergens[]` |
| `carts` | Per-user shopping carts | Scoped by `user_id`; integer `version` incremented on every mutation |
| `cart_items` | Dish line items in active cart | Unique `(cart_id, dish_id)`; `unit_price` sourced from DB |
| `order_confirmations` | Server-side confirmation locks | Random `conf_*` ID, `cart_version`, `cart_hash`, `approval_level`, `expires_at`, `consumed_at` |
| `orders` | Confirmed food orders | Unique `confirmation_id`; `delivery_address_snapshot` JSON |
| `order_items` | Immutable line items snapshot | Authoritative `dish_original_id`, `dish_name`, `unit_price`, `quantity` |
| `order_status_events` | Timestamped lifecycle audit trail | Appended monotonically per transition |
| `conversations` & `conversation_messages` | Persistent Genie chat & state machine | `user_id` scoped; `metadata` holds real tool-call traces |
| `audit_events` | Security & policy telemetry | Sensitive tokens/passwords redacted before persistence |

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
           ▼ subtotal <= ₹2,000                                    ▼ subtotal > ₹2,000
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
- For subtotals strictly exceeding **₹2,000**, `preview_order` sets `approvalLevel = HIGH_VALUE_REQUIRED`; `place_order` rejects placement (`HIGH_VALUE_APPROVAL_REQUIRED`) until secondary explicit approval updates `approvalLevel = HIGH_VALUE_APPROVED`.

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

- **Agent States** (`packages/shared/src/state-machine.ts`): `IDLE`, `UNDERSTANDING_REQUEST`, `CLARIFYING`, `SEARCHING`, `SELECTING`, `CART_EDITING`, `PREVIEW_READY`, `AWAITING_CONFIRMATION`, `AWAITING_HIGH_VALUE_APPROVAL`, `ORDER_PLACED`, `TRACKING`, `ERROR`. Transitions are validated with `assertAgentTransition`, preventing direct jumps from `SEARCHING` or `CART_EDITING` to `ORDER_PLACED`.
- **Order Lifecycle Simulator** (`packages/commerce/src/simulator.ts`): Background polling loop advances active orders through `PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` at deterministic intervals (`ORDER_SIM_STEP_MS`), emitting live SSE updates on `GET /api/orders/stream`. Cancellation is permitted exclusively in `PLACED` or `ACCEPTED`.
