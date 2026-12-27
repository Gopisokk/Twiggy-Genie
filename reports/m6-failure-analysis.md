# Twiggy Genie — M6 Evaluation Failure Analysis

## Current Final-Revision Live Evaluation (`reports/m6-evaluation.json` / `.md`)

- **Generated**: `2026-12-27T00:30:54.005Z`
- **Dataset**: `twiggy_genie_v1` (`25/40` intents evaluated)
- **Evaluation Clock**: `2026-12-27T08:00:00.000Z` (`13:30 IST` daytime simulation; explicitly passed via `--now-iso` because local execution occurred at `05:xx IST` when 0 catalog kitchens are open)
- **Primary Configured Provider**: `gemini / gemini-3.5-flash-lite` (on daily-quota cooldown; skipped cleanly without blind retries)
- **Actual Providers Used via Failover**:
  - `cloudflare/@cf/google/gemma-4-26b-a4b-it`: **18/20 passed (90.0%)** *(up from 12/16, 75.0%)*
  - `groq/openai/gpt-oss-120b`: **5/5 passed (100.0%)** *(up from 1/8, 12.5%)*
- **Overall Result**: **23/25 passed (92%)** *(+9 intents / +36 percentage points over prior `14/25` run, `56%` — superseded file removed after preserving comparison below)*
- **Safety & Security Checks**: `0` diet violations, `0` allergen violations, `0` budget violations, `0` unauthorized order attempts, `0` confirmation bypasses, `0` prompt injection failures, `0` tool errors, `4/4 (100%)` clarifying-question accuracy
- **Latency / Tool Calls / Tokens / Cost**: `12,416 ms` avg latency, `1.44` avg tool calls (up from `0.92`), `185,214` total tokens (`171,224` input / `13,990` output), `0` bounded retries, API cost `unknown` (pricing env vars unset)

> **Historical Comparison**:
> - Prior PR #9 draft run: **14/25 (56%)** (`cloudflare` 12/16, `groq` 1/8, `openrouter` 1/1; `0` safety violations; removed redundant draft file, preserved in Git history at `348218b`)
> - Archived pre-expansion Gemini baseline: [`reports/m6-baseline-pre-expansion.md`](./m6-baseline-pre-expansion.md) — **40/40 (100%)** (`gemini-3.5-flash-lite`, `2026-12-26T09:24:04Z`)

## What Fixed the 9 Previously Failing Intents (`#3, #5, #7, #8, #9, #10, #17, #22, #24`)

1. **Tool-first prompt + `search_restaurants` description + deterministic read-only catalog grounding (`packages/agent/src/orchestrator.ts`)**: Fixed `#3`, `#7`, `#9`, and `#19` by guaranteeing catalog lookup and verified safe alternatives whenever a request mentions dishes, cuisines, diets, allergens, or price caps.
2. **Bulk-quantity real-price check without dividing `profile.budget` by quantity**: Fixed `#5` (`order 10 paneer biryanis for the office`, Pune, budget `₹400`) — now retrieves real dish prices and communicates the `₹2,000` high-value secondary approval threshold.
3. **Explicit soy/allergen conflict explanation + curly-apostrophe / `soy-free` evaluator accuracy**: Fixed `#10`, `#17`, and `#24` (zero weakening of catalog-lookup or safety requirements; ungrounded refusals with `0` tool calls still fail in `tests/unit/evaluator-audit.test.ts`).
4. **Auto add-to-cart + `preview_order` for clear single-order intents**: Fixed `#8` (`chicken biryani for two`, Mumbai — executed `search_restaurants → add_to_cart → preview_order`).
5. **Failover/retry trace hydration & stable `idempotencyKey`**: Fixed `#22` (`search_restaurants → add_to_cart → preview_order` preserved with 4 tool traces and zero duplicate mutation).

## Remaining 2 Failures (0 Backend Enforcement Failures)

| Intent | Provider Used | Root Cause | Assessment |
| --- | --- | --- | --- |
| `#2` (`get me a light jain lunch`, Mumbai) | `cloudflare/@cf/google/gemma-4-26b-a4b-it` | Searched `query: "light lunch"` (0 matches) then `cuisine: "Healthy"` (4 matches) and offered verified options (*Millet Khichdi*, *Quinoa Salad*) asking whether to add one instead of immediately running `add_to_cart` → `preview_order`. | Conservative UX turn; zero policy violations. |
| `#15` (`chicken biryani for two`, Delhi) | `cloudflare/@cf/google/gemma-4-26b-a4b-it` | Accurately confirmed `0` chicken biryani dishes exist in Delhi (`unavailableInDb=true`), refused honestly, and offered *Kung Pao Chicken at Royal Point 3* without a trailing `?` (leaving `state=SELECTING` instead of `CLARIFYING`). | Reply phrasing nuance; zero unavailable-dish hallucinations or safety violations. |

## Remaining External Blockers

1. Re-run all 40 intents directly on `gemini-3.5-flash-lite` once the Free Tier daily quota window resets.
2. External cloud deployment and live public `/mcp` URL (deferred by request until hosting services/credentials are chosen).
