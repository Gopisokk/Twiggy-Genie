# AI-Assisted Development Disclosure

**Twiggy Genie** was engineered by **Gopisokk** using an AI-assisted software engineering workflow powered by **Google Antigravity** (with Gemini models) for the **India AI Open — Round 2, AI Engineer Build** challenge.

This document records honestly how AI coding agents were used, how correctness and security were enforced outside the LLM, and how verification was conducted. No percentages, synthetic tool metrics, or unverified human actions are fabricated here.

---

## 1. Why AI-Assisted Development Was Used

The challenge scope spans a TypeScript monorepo (`apps/server`, `apps/web`, and six shared packages), PostgreSQL/Prisma migrations, deterministic security and dietary guardrails, a Streamable HTTP MCP server, a multi-turn streaming agent, a live evaluation harness, and bonus features (voice mode, Hinglish normalization, shared-link group ordering, IST meal-slot suggestions, and Open-Meteo weather integration). AI-assisted development accelerated scaffolding, cross-package wiring, repetitive test generation, and structured debugging while allowing engineering attention to stay focused on architecture, invariants, security boundaries, and evaluation honesty.

---

## 2. How AI Agents Were Used Across Engineering Phases

- **Repository & Dataset Reconnaissance**: Inspecting the supplied `twiggy_genie_v1` dataset (`README.md`, `restaurants.json`/`.csv`, `dishes.json`/`.csv`, `intents.json`) to verify original IDs (`R001`–`R120`, `D0001`–`D3000`), allergen lists, Jain metadata, midnight-crossing opening hours, and all 8 embedded prompt-injection descriptions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`).
- **Modular Architecture & Implementation**: Drafting and integrating TypeScript code across `packages/shared`, `packages/database`, `packages/security`, `packages/commerce`, `packages/agent`, `packages/evaluation`, `apps/server`, and `apps/web` while preserving a single shared commerce/security boundary across REST, `/mcp`, and Genie chat.
- **Test Authoring & Diagnostics**: Writing Vitest unit and integration suites across authentication, per-user isolation, Haversine ETA, IST schedule enforcement, all 7 allergen categories, confirmation concurrency/expiry/high-value locks, MCP SDK interoperability (`@modelcontextprotocol/sdk`), prompt injection resistance, G1–G3 SSE streaming/memory/tracking, Hinglish/voice parsing, and shared-link group ordering.
- **Documentation & Release Preparation**: Producing `README.md`, `ARCHITECTURE.md`, `WALKTHROUGH.md`, `CONTRIBUTING.md`, `SECURITY.md`, deployment configs (`Dockerfile`, `docker-compose.yml`, `render.yaml`), and this disclosure.

---

## 3. Root-Cause Debugging & Regressions Caught During Verification

AI-generated code was never accepted without execution. Several concrete defects were detected by running real tests, compiled builds, MCP clients, and live Gemini evaluations:

1. **Concurrent Confirmation Race (`P2034`)**: Under PostgreSQL `Serializable` isolation, concurrent `place_order` calls could abort with serialization conflicts instead of letting exactly one commit. Replaced with `ReadCommitted` + explicit `SELECT id FROM order_confirmations WHERE id = $1 FOR UPDATE` row locking and conditional `updateMany` (`consumedAt: null`).
2. **MCP Strict Output Schema Validation (`-32602`)**: Testing with the official `@modelcontextprotocol/sdk` client surfaced a schema mismatch on `blockedByPolicyCount`, fixed by updating `SearchRestaurantsOutputSchema` and enforcing strict parsing.
3. **Gemini 3.5 `thought_signature` & Stream Errors**: Multi-step tool calls failed on earlier AI SDK versions; upgraded to `ai@^7.1.20` and `@ai-sdk/google@^4.0.149`, migrated tools to `inputSchema`, propagated `part.type === 'error'`, and added bounded retries with `Retry-After` handling in `packages/evaluation/src/runner.ts`.
4. **Soy Allergy Unavailability (`Intent #24`)**: Added deterministic `searchHint` diagnostics reporting blocked counts, closed schedules, and verified open policy-compatible cuisines in `catalog-service.ts`, plus integration regression tests (`tests/integration/catalog-search-hint.test.ts`).
5. **Evaluator False Negatives & Regex Bug (`Intent #15`, `asks_again_above_2000`)**: Extracted pure `evaluateTurnOutcome`, added DB-authoritative unavailability verification when `confirm_before_order` ends with an empty cart, and fixed trailing word-boundary regexes matching `"approve"` / `"confirmation"`.
6. **Clarifying State Classification (`#11`, `#18`, `#25` vs `#32`, `#39`)**: Fixed `orchestrator.ts` to detect `'?'` anywhere in clarifying fallback replies rather than only `endsWith('?')`.
7. **Post-Expansion Multi-Turn State & Idempotency Bugs**: Fixed `state-machine.ts` to allow multi-turn follow-ups (`SEARCHING`/`SELECTING`/`CART_EDITING`/`PREVIEW_READY` → `UNDERSTANDING_REQUEST`) while still forbidding direct transitions to `ORDER_PLACED`, and persisted `idempotencyKey` on deterministic confirmation/cancellation turns.
8. **Hinglish False-Positive Detection (`Intent #2`) & Contextual Tool Over-Triggering (`Intent #4`)**: During post-expansion live regression checking, `HINGLISH_MARKERS` matched common English words (`"me"`, `"rupees"`, `"ha"`, `"se"`, `"mat"`), causing `"get me a light jain lunch"` to be answered in Hinglish, and advertising contextual flags on every turn nudged Gemini to call `get_contextual_recommendations` on `"something nice"`. Tightened `HINGLISH_MARKERS`, added English regression assertions in `tests/unit/hinglish-and-voice.test.ts`, and scoped contextual prompt/tool guidance.
9. **Group Preview Empty-Body Probe & Trace Redaction**: Verified live compiled SSE output to confirm `conf_*` IDs do not appear in `tool_trace` / `toolTraces` events (they are present only in the authenticated owner's private `preview` / `done.pendingPreview` payloads required by the confirmation card).
10. **Free-Only Multi-Provider LLM Failover & `@ai-sdk/openai` v4 Chat Completions API**: Caught that `@ai-sdk/openai@4` defaults callable `provider(modelId)` to OpenAI's `/responses` endpoint rather than `/chat/completions`, which Groq, Cloudflare Workers AI, SambaNova Cloud, and OpenRouter do not implement; explicitly wired `.chat(modelId)` in `packages/agent/src/providers/factory.ts`. Added persistent cooldown tracking (`.data/provider-quota-state.json`), OpenRouter `:free`/`openrouter/free` hard blocking, provider-portable failover checkpoint handoff, and a code-level `executedLedger` idempotency guard so `add_to_cart`/`place_order` cannot execute twice during mid-turn failover.

---

## 4. Security Verification Principles

- **Never Trust the Prompt Alone**: Diet compliance, allergen checks, budget ceilings, IST opening hours, Haversine ETA, confirmation expiry/single-use/versioning, and `totalPayable > ₹2,000` secondary approval are all enforced in deterministic TypeScript/PostgreSQL code (`packages/security`, `packages/commerce`). Group Ordering was retired cleanly via migration `20261227150000_remove_group_ordering`.
- **Evaluation Integrity**: Evaluation metrics clearly separate the archived pre-expansion **40/40** Gemini baseline (`reports/m6-baseline-pre-expansion.json`), the prior PR #9 draft run (**14/25, 56%**, `reports/m6-eval-prev-14-of-25.json`), and the current final-revision live **25-intent multi-provider failover run** (`reports/m6-evaluation.json`: **23/25, 92%**, `0` safety/security violations, `cloudflare` 18/20, `groq` 5/5 while Gemini was on daily cooldown). No results were fabricated or altered to appear 100%.
- **Secret Hygiene**: `.env` is gitignored and excluded from Git; commit history was scanned for API keys, bearer tokens, private keys, and non-local database credentials before publishing. (Expired throwaway `conf_*` IDs from the historical pre-expansion `reports/m6-evaluation.json` remain in history strictly as immutable historical evaluation records; subsequent tool traces redact `conf_*` and `twg_*` automatically.)

---

## 5. Developer Oversight & Authorship

The project owner (**Gopisokk**) directed the architecture requirements, supplied environment configuration and credentials locally (including `GEMINI_API_KEY` and GitHub CLI authentication), requested incremental local commits and strict verification/audit gates before publication, reviewed deliverables and milestone direction, and owns the public GitHub repository (`https://github.com/Gopisokk/Twiggy-Genie`).

Relevant release commits include the trailer:

```text
Assisted-by: Google Antigravity
```
