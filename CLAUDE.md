## Forbidden Directories

- `apps/extension/` is frozen and no longer under development.
- Do not read, modify, or review any files under this directory.
- Active extension work belongs in `../aisee-browser-extension`.

## Forbidden Operations: Direct Database Writes

- Never run `pnpm prisma-db-push` (or `prisma db push` / `prisma db execute` in any form), and never execute SQL directly against any database.
- `postiz-app` belongs to `aisee_postiz_dev`, while `aisee_dev` belongs to `aisee-core`. Running `db push` against a misconfigured `.env` previously dropped 15 `aisee-core` tables.
- Agents stop at updating `schema.prisma` and preparing migration SQL files under `libraries/nestjs-libraries/src/database/prisma/migrations/`, then report explicit human/CI rollout instructions.

## Full Repository Rules

- Follow every section of `AGENTS.md` in this repository (Architecture Understanding, Minimal Necessary Changes, and Post/Reply State Changes).
