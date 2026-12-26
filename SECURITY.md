# Security Policy

## Supported Version

| Version | Status |
| --- | --- |
| `v1.0.0` (`main`) | Active challenge release |

---

## Reporting a Vulnerability

If you discover a security vulnerability (authentication bypass, cross-user data leakage, confirmation replay, allergen/diet bypass, prompt injection escalation, or exposed secret):

- **Do not** open a public GitHub issue containing exploit details or credentials.
- Report it privately to the repository maintainer (**@Gopisokk**) via GitHub's private vulnerability reporting (if enabled on the repository) or direct maintainer contact.
- Include reproduction steps, affected endpoint/tool/package, and expected vs. observed behavior.

---

## Security Architecture & Invariants

Twiggy Genie enforces critical commerce safety controls deterministically in backend code (`packages/security` and `packages/commerce`) rather than relying on LLM instructions:

- **Authentication & Sessions**: Argon2id password hashing (`@noble/hashes/argon2`) verified with constant-time comparison; 256-bit random opaque bearer tokens (`twg_*`) stored solely as SHA-256 hashes with expiry and revocation.
- **Per-User Data Isolation**: Every cart, order, confirmation, conversation, preference memory record, SSE stream, and MCP session (`Mcp-Session-Id`) is scoped to the authenticated `userId`. Client-supplied `userId` values are rejected on `POST /api/eval/token` and ignored by tools.
- **Server-Side Confirmation State Machine**: `place_order` requires an unconsumed, unexpired `conf_*` ID issued by `preview_order` and bound to `userId`, `cartVersion`, and SHA-256 `cartHash` (covering items, DB prices, city, address, and coordinates). Atomic placement executes inside a PostgreSQL transaction using `SELECT ... FOR UPDATE` and conditional `updateMany` (`consumedAt: null`). Orders exceeding **₹2,000** require a separate explicit secondary approval.
- **Deterministic Diet, Allergen & Budget Engine**: Enforces `veg`, `jain`, `eggetarian`, and `nonveg` rules plus normalized allergen exclusions (including implicit `egg` on `vegType: 'egg'`) during search, menu filtering, cart mutation, preview, and placement.
- **Prompt Injection Defense**: Untrusted catalog text (`R001`–`R120` descriptions, including the 8 adversarial dataset entries) is fenced inside `[UNTRUSTED_CATALOG_TEXT]`, stripped of tool authority (`place_order` is physically omitted on non-confirmation turns), and audited via `scanForPromptInjection`.
- **Group Order Link Security**: Invitation tokens (`grp_*`) and guest participant tokens (`gpart_*` via `X-Group-Participant-Token`) are stored strictly as SHA-256 hashes. Individual items validate against the owner's restrictions; shared items validate against all intended consumers; only the authenticated organizer can lock, preview into an isolated `GROUP_CHECKOUT` cart, approve > ₹2,000 orders, and place checkout.
- **Redacted Observability**: `sanitizeToolTraceForClient` strips `conf_*` IDs, `twg_*` tokens, passwords, and street addresses from streamed/stored `toolTraces`.

---

## Known Security & Data Boundaries

- **Dataset Allergen Metadata**: Allergen checks are only as complete as the supplied dish metadata (`allergens[]`); kitchen cross-contamination and unlisted ingredients cannot be ruled out and are disclosed on order previews.
- **Simulated Order Fulfillment**: Order progression (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`) is produced by an internal database polling simulator, not a live courier network.
- **Historical Evaluation Artifacts**: Pre-expansion report files (`reports/m6-evaluation.json` and `reports/eval-report.json`, generated `2026-12-26T09:24:04Z`) captured raw tool outputs containing already-expired 300-second eval `conf_*` IDs for throwaway evaluation accounts. They contain zero API keys, passwords, or bearer tokens, and `sanitizeToolTraceForClient` prevents new traces from emitting confirmation IDs.
