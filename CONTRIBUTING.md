# Contributing to the Cello TypeScript SDK

Bugs and feature requests: open an issue. Security problems: follow the Security policy, never a public issue.

1. Fork, branch from `main`, one concern per PR.
2. `pnpm install && pnpm check`.
3. Follow `AGENTS.md`; add an entry under `[Unreleased]` in `CHANGELOG.md` for user-visible changes.
4. Run `pnpm check`, `pnpm test:crd` and `pnpm pack-test` before pushing.
5. Open a PR against `main`.

Contributions are licensed under the Apache License 2.0 (`LICENSE`).
