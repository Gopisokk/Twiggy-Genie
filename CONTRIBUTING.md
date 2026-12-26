# Contributing to Twiggy Genie

Thank you for your interest in contributing to **Twiggy Genie**. Please follow these engineering and security standards when submitting changes.

---

## Local Development Setup

1. Install prerequisites: **Node.js >= 20 LTS**, **pnpm 10**, and **PostgreSQL 16+**.
2. Clone and install dependencies:
   ```bash
   git clone https://github.com/Gopisokk/Twiggy-Genie.git
   cd Twiggy-Genie
   pnpm install
   cp .env.example .env
   ```
3. Configure `DATABASE_URL` in `.env` (plus `GEMINI_API_KEY` if running live Genie chat or M6 evaluations). Never commit `.env`.
4. Validate dataset, apply migrations, and seed PostgreSQL:
   ```bash
   pnpm validate-dataset
   pnpm db:generate
   pnpm db:migrate:deploy
   pnpm db:seed
   ```
5. Start backend and frontend in separate terminals or in parallel:
   ```bash
   pnpm dev
   ```

---

## Pull Request & Commit Standards

- Use **Conventional Commits** (`feat:`, `fix:`, `security:`, `test:`, `docs:`, `refactor:`, `chore:`, `build:`, `ci:`).
- Keep commits focused and logically scoped.
- If AI coding assistants were substantially used, disclose them transparently (for example with an `Assisted-by:` commit footer and accurate notes in your PR description).

---

## Mandatory Security & Architecture Rules

1. **Single Commerce/Security Boundary**: REST (`/api/*`), MCP (`/mcp`), and Genie (`@twiggy/agent`) must invoke shared `@twiggy/commerce` and `@twiggy/security` domain services. Do not duplicate auth or policy checks in routes or prompts.
2. **Deterministic Guardrails**: Never delegate diet, allergen, budget, IST availability, confirmation validity, or high-value (> ₹2,000) approval decisions solely to an LLM prompt.
3. **Preserve Required Contracts**: Keep original dataset IDs (`R001`–`R120`, `D0001`–`D3000`), `POST /api/eval/token`, and the exact 8 MCP tool names/schemas on `/mcp` intact.
4. **Honest Evaluation & Traces**: Never hardcode test/intent answers, alter expected dataset outcomes, or emit secrets/bearer tokens/`conf_*` IDs in public tool traces.
5. **No Secrets**: Never commit `.env`, API keys, passwords, private keys, or database dumps.

---

## Verification Before Opening a PR

Run all checks locally and report actual outcomes:

```bash
pnpm test
pnpm typecheck
pnpm build
```

When modifying prompt logic, dietary/allergen filters, or commerce tools, add or update corresponding unit/integration tests under `tests/unit/` or `tests/integration/`.
