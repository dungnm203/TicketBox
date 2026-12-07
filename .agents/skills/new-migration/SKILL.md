---
name: new-migration
description: >-
  Use this skill whenever adding, altering, or indexing PostgreSQL tables,
  constraints, or columns in Ticketbox. Enforces versioned SQL up/down
  migrations, Prisma 7 schema sync, and rollback verification without ever
  running prisma migrate.
---

# New PostgreSQL Migration Workflow

## Rules
- Never run `prisma migrate`. SQL files in `database/migrations/` are the single source of truth.
- Never edit an already-applied migration (checksum mismatch will fail `src/migrate.ts`).
- Follow naming conventions in `docs/DATABASE_DESIGN.md` (singular `snake_case`, PK `<table>_id`, prefixed business columns, `TIMESTAMPTZ` UTC, `TEXT + CHECK` instead of native PG enums).
- Ask the user before running any command that mutates a live database (`db:migrate`, `db:rollback`, `test:db`).

## Steps
1. Check existing files in `database/migrations/` to determine the next sequential prefix (`NNNN`, e.g., `0002_<slug>`).
2. Create **both** files:
   - `database/migrations/NNNN_<slug>.up.sql`
   - `database/migrations/NNNN_<slug>.down.sql` (must cleanly revert every object created in `.up.sql`).
3. Mirror every table, column, `@map`, `@@map`, unique constraint, index, and FK in `packages/database/prisma/schema.prisma`.
4. Regenerate Prisma 7 client and verify static checks:
   ```powershell
   pnpm db:generate
   pnpm --filter @ticketbox/database build
   pnpm --filter @ticketbox/database typecheck
   pnpm --filter @ticketbox/database lint
   ```
5. Add or update constraint assertions (`23505`, `23514`) in `packages/database/test/db-integrity.test.ts` for any new invariant.
6. Update `docs/DATABASE_DESIGN.md` if ERD, constraints, or indexes changed.
7. Ask the user for confirmation before running live DB verification:
   ```powershell
   pnpm db:migrate
   pnpm db:rollback
   pnpm db:migrate
   pnpm test:db
   ```
