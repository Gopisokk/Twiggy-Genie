# Twiggy Genie — Zero-Cost Deployment Guide

Deploy Twiggy Genie using **\$0 / free tiers only** — no paid services, no billing methods required, and zero paid LLM/STT fallbacks:

- **Database**: **Neon Free PostgreSQL** (pooled runtime `DATABASE_URL` + direct migration `DIRECT_URL`)
- **Backend + Streamable HTTP `/mcp`**: **Render Free** Docker Web Service (`plan: free`, `healthCheckPath: /live`)
- **Frontend**: **Vercel Hobby** Next.js monorepo (`apps/web`)
- **Keep-Alive Monitoring**: **UptimeRobot Free** (HTTP GET every 5 minutes against `/live` only)

```text
UptimeRobot Free (5 min) ──▶ Render Free /live  (NO PostgreSQL query — Neon sleeps when idle)
Vercel Hobby (apps/web)  ──▶ Render Free /api/*, /mcp, SSE
Render Free              ──▶ Neon Free PostgreSQL (pooled DATABASE_URL at runtime; DIRECT_URL for migrate deploy)
```

> **Free-tier honesty & limits**:
> - **Render Free** sleeps after ~15 minutes without inbound HTTP traffic (cold start ~30–60s unless pinged by UptimeRobot). Free Web Services share `750` instance-hours/month across your account.
> - **Neon Free** scales compute to zero when idle (`~100` CU-hours/month, `0.5 GB` storage). Because `/live` does **not** query PostgreSQL and the order simulator is **event-driven** (zero idle polling), UptimeRobot pings keep Render warm **without** burning Neon compute hours.
> - **Single-instance MCP sessions**: Stateful `Mcp-Session-Id` entries live in memory on the single Render Free instance (`MCP_MAX_SESSIONS=200`, `MCP_MAX_SESSIONS_PER_USER=10`, `MCP_SESSION_IDLE_TTL_MS=1800000`). All persistent data (`users`, `sessions`, `catalog`, `carts`, `confirmations`, `orders`, `events`, `conversations`, `preferences`, `audit_events`, `provider_quota_states`, `provider_failover_events`, `tool_execution_records`) lives strictly in **Neon PostgreSQL**, never on the Render filesystem.
> - **Zero paid AI fallbacks**: `LLM_QUOTA_STORE=postgres` and `LLM_ALLOW_EPHEMERAL_QUOTA_STORE=false` prevent ephemeral state loss; `OPENROUTER_MODEL=openrouter/free` restricts OpenRouter strictly to free routes.

---

## 1. Neon Free PostgreSQL

1. Create a free project in Neon (`https://neon.tech`, PostgreSQL 16).
2. From **Connect** copy **both** connection strings:
   - **Pooled connection** (`-pooler` hostname) → use as `DATABASE_URL` and ensure `?sslmode=require&pgbouncer=true` is present.
   - **Direct connection** (no `-pooler`) → use as `DIRECT_URL` with `?sslmode=require`.
3. From your local checkout, seed the catalog once (idempotent — safe to re-run):
   ```bash
   DATABASE_URL="<NEON_POOLED_URL>" DIRECT_URL="<NEON_DIRECT_URL>" pnpm db:migrate:deploy
   DATABASE_URL="<NEON_POOLED_URL>" DIRECT_URL="<NEON_DIRECT_URL>" pnpm db:seed
   ```
   Verify `120` restaurants and `3,000` dishes were inserted.

---

## 2. Render Free Backend + `/mcp`

### Dashboard Settings (or Blueprint via `render.yaml`)
- **Service Type**: Web Service (`runtime: docker`, `region: singapore`)
- **Plan**: `Free` (`plan: free`)
- **Branch**: `main`
- **Dockerfile Path**: `./Dockerfile` *(runs `prisma migrate deploy`, idempotent skip-if-seeded `pnpm db:seed`, then starts `apps/server/dist/index.js`)*
- **Health Check Path**: `/live` *(do **not** use `/health` here, or Render probes will keep Neon awake continuously)*
- **Instances**: `1` (required for in-memory `Mcp-Session-Id` affinity)

### Required Backend Environment Variables

| Variable | Value / Source | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enforces Postgres quota store & strict checks |
| `PORT` | `4000` | Matches `EXPOSE 4000` in `Dockerfile` |
| `HOST` | `0.0.0.0` | Listen on all container interfaces |
| `DATABASE_URL` | Neon pooled URL (`?sslmode=require&pgbouncer=true`) | Runtime Prisma queries |
| `DIRECT_URL` | Neon direct URL (`?sslmode=require`) | Used by `prisma migrate deploy` in container `CMD` |
| `CORS_ORIGIN` | `https://<your-vercel-app>.vercel.app` | Exact frontend origin (no `*`) |
| `ALLOWED_HOSTS` | `<your-render-service>.onrender.com` | Trusted Host header allowlist for `/mcp` |
| `PUBLIC_SERVER_URL` | `https://<your-render-service>.onrender.com` | Public backend base URL |
| `LLM_PROVIDER` | `cloudflare` | Default primary in `render.yaml` (`gemini` also supported when `GEMINI_API_KEY` is set) |
| `LLM_PROVIDER_ORDER` | `cloudflare,groq` | Default free-tier sequence in `render.yaml` (expandable with `gemini,sambanova,openrouter`) |
| `LLM_QUOTA_STORE` | `postgres` | Persists cooldowns in Neon, never local disk |
| `LLM_ALLOW_EPHEMERAL_QUOTA_STORE` | `false` | Disallows ephemeral filesystem fallback |
| `LLM_DAILY_QUOTA_COOLDOWN_SECONDS` | `21600` | 6h conservative fallback cooldown |
| `GEMINI_API_KEY` | Free AI Studio key | Secret (`sync: false`) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Free-tier tool-calling model |
| `GROQ_API_KEY` | Free GroqCloud key | Optional failover LLM + free Whisper STT |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Free model |
| `CLOUDFLARE_API_TOKEN` | Free Workers AI token | Optional failover LLM |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID | Required if `CLOUDFLARE_API_TOKEN` set |
| `CLOUDFLARE_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Free Neurons allowance |
| `SAMBANOVA_API_KEY` | Free SambaNova key | Optional failover LLM |
| `SAMBANOVA_MODEL` | `gpt-oss-120b` | Free model |
| `OPENROUTER_API_KEY` | Free OpenRouter key | Optional failover LLM |
| `OPENROUTER_MODEL` | `openrouter/free` | Hard-locked to free routes only |
| `STT_PROVIDER` | `groq` | Free Whisper STT (`whisper-large-v3-turbo`) |
| `STT_MODEL` | `whisper-large-v3-turbo` | Used only when `GROQ_API_KEY` is set |
| `AUTH_TOKEN_TTL_HOURS` | `72` | Opaque bearer session lifetime |
| `CONFIRMATION_TTL_SECONDS` | `300` | Order confirmation window |
| `HIGH_VALUE_THRESHOLD_INR` | `2000` | Secondary approval gate on `totalPayable` |
| `EVAL_TOKEN_RATE_LIMIT` | `30` | Requests/min/IP for `POST /api/eval/token` |
| `EVAL_USER_TTL_HOURS` | `24` | Stale eval-only account cleanup cutoff |
| `EVAL_CLEANUP_INTERVAL_MS` | `21600000` | 6h interval to minimize idle Neon wakeups |
| `MCP_SESSION_IDLE_TTL_MS` | `1800000` | 30m idle session expiration |
| `MCP_MAX_SESSIONS` | `200` | Global active MCP session cap |
| `MCP_MAX_SESSIONS_PER_USER` | `10` | Per-user active MCP session cap |
| `DELIVERY_SPEED_KMH` | `24` | ETA speed model |
| `DISPATCH_OVERHEAD_MINUTES` | `4` | ETA dispatch overhead |
| `ORDER_SIM_STEP_MS` | `15000` | Simulated order step delay (event-driven) |
| `WEATHER_API_BASE_URL` | `https://api.open-meteo.com/v1/forecast` | Free keyless weather forecast API |
| `WEATHER_TIMEOUT_MS` | `4000` | Weather request timeout |
| `WEATHER_CACHE_TTL_MS` | `600000` | 10m city-level cache |

---

## 3. Vercel Hobby Frontend (`apps/web`)

### Dashboard Settings
- **Framework Preset**: `Next.js`
- **Root Directory**: `apps/web`
- **Include source files outside of the Root Directory**: `Enabled` (Vercel default for monorepos — needed so `@twiggy/shared` builds)
- **Install Command** (also committed in `apps/web/vercel.json`):
  ```text
  cd ../.. && pnpm install --frozen-lockfile
  ```
- **Build Command** (also committed in `apps/web/vercel.json`):
  ```text
  cd ../.. && pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/web build
  ```
- **Output Directory**: `.next`
- **Node.js Version**: `22.x`

### Required Frontend Environment Variables

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | `https://<your-render-service>.onrender.com` (no trailing slash) |

---

## 4. UptimeRobot Free Monitor

1. Create a free account at `https://uptimerobot.com`.
2. Add Monitor:
   - **Type**: `HTTP(s)`
   - **Friendly Name**: `Twiggy Genie Backend Live`
   - **URL**: `https://<your-render-service>.onrender.com/live` *(must be `/live`, NOT `/health`)*
   - **Monitoring Interval**: `5 minutes`
   - **HTTP Method**: `GET` (expects `200 OK`)

---

## 5. Post-Deploy Verification Checklist

1. **Liveness (no DB wakeup)**: `curl -i https://<render>/live` → `200` with `{"status":"ok",...}` (no `database` field).
2. **Readiness (DB + seed check)**: `curl -i https://<render>/health` → `200` with `restaurants: 120`, `dishes: 3000`.
3. **Eval token contract**:
   ```bash
   curl -X POST https://<render>/api/eval/token \
     -H "Content-Type: application/json" \
     -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
   ```
   Returns `200 {"token":"twg_..."}`.
4. **Public `/mcp` check**: Confirm missing/invalid Bearer returns `401`, valid Bearer connects via Streamable HTTP (`@modelcontextprotocol/inspector` or official SDK) and lists the exact **8** required tools.
5. **Frontend CORS & ordering check**: Open `https://<vercel>.vercel.app`, confirm no CORS errors, `/group` returns `404`, and `Subtotal` / `Delivery fee` / `GST` / `Total payable` render on `/cart`, `/chat`, and `/orders`.
6. **Optional stale eval cleanup**:
   ```bash
   DATABASE_URL="<NEON_POOLED_URL>" DIRECT_URL="<NEON_DIRECT_URL>" pnpm cleanup:eval-users -- --dry-run
   ```
