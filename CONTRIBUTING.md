# Contributing

1. `pnpm install`, then `docker compose up -d postgres redis` and `pnpm db:migrate`.
2. Make your change with tests. Domain logic belongs in `src/domain` and should be covered by unit tests. Anything that touches the database or queue needs an integration test.
3. Run `pnpm format && pnpm lint && pnpm typecheck && pnpm test:all`.
4. Use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `refactor:`).
5. For changes to delivery semantics, update `docs/architecture.md` and add an ADR in `docs/decisions` if the decision is not obvious from the code.

Schema changes: edit `prisma/schema.prisma`, then run `pnpm exec prisma migrate dev --name <change>` and commit the generated migration.
