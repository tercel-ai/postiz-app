# Gemini Instructions (`postiz-app`)

> Managed by `aisee-dev-workspace/devflow`. Repo-local rules live in `AGENTS.md` and `docs/`.

- **Primary Rule Source**: Read and strictly obey `AGENTS.md` (and relevant `docs/*`) in this repository, plus global invariants in `../aisee-dev-workspace/devflow/rules/workspace-invariants.md`.
- **Ephemeral Planning & Skill Freedom**: `planning/` is local ephemeral working memory (`.gitignore`d). Developers may use any preferred skills/workflow locally, but must NOT commit `planning/` files to git; share active plans/evidence on GitHub Issues/PRs and update living docs in `docs/` or `../aisee-dev-workspace/architecture/`.
- **Default Branch**: `main`
- **Verification Mode**: `headless_ci`
- **Tests**: `pnpm exec vitest run --exclude 'apps/extension/**' --exclude '**/*.sql.spec.ts' --exclude '**/probe-flairs.spec.ts' --exclude '**/engage-normalize-sql-parity.spec.ts'`
- **Typecheck / Lint**: `pnpm run build:backend`
- **Notes**: NEVER run prisma db push or direct SQL. Schema migrations must be prepared as SQL files and executed by humans or deployment pipeline.
