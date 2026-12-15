# 0001. Zero-dependency core

- Status: Accepted
- Date: 2026-12-06

## Context

The SDK is imported by TypeScript services that already carry their own dependency graphs. Every runtime dependency in the SDK's `package.json` becomes a constraint on all of them, and a supply-chain surface in every worker image.

The worker protocol is defined by cello's `docs/protocol/worker-v1.md`. The SDK implements it and does not redefine it.

## Decision

- `package.json` has no `dependencies`. The core entry points (`.`, `./pipeline`, `./testing`) use only Node globals and builtins. `scripts/deps-check.ts` and the `no-restricted-imports` rule in `eslint.config.mjs` enforce it in `pnpm check`.
- Code that needs a third-party library is an entry point of its own with an optional peer dependency (ADR 0003).
- Protocol behaviour follows `worker-v1.md` and `orchestrator-v1.openapi.yaml` in the cello repository; when the SDK and the document disagree, the document wins.

## Consequences

- Installing the SDK adds no package to the consumer's lockfile.
- The SDK ships its own YAML writer for the fixed manifest shape and its own in-memory fake orchestrator instead of libraries.
- Integrations (Prometheus, OpenTelemetry) are loaded only by importing their entry point.
