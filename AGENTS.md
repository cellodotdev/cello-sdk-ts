# AGENTS.md

Single source of agent rules for this repo. Humans: see `README.md`.

## Project

`cello-sdk-ts` is the TypeScript SDK for Cello (`cellodotdev/cello`): a worker runtime, pipeline manifests declared in TypeScript, and an orchestrator client.
Protocol behaviour is defined by cello's `docs/protocol/worker-v1.md` and `docs/protocol/orchestrator-v1.openapi.yaml`; the SDK follows those documents and does not redefine them.
It ports the design of `cello-sdk-go`; keep behaviour, messages and log keys aligned with it.

## Repo map

```
src/index.ts, errors.ts, credentials.ts, logger.ts   root entry point: errors, credentials, logging, worker, client
src/transport.ts, clock.ts                           HTTP transport and timers shared by worker and client (internal)
src/worker/                                          worker runtime
src/client/                                          orchestrator API client
src/pipeline/                                        Pipeline types, validation and YAML manifest generation (./pipeline)
src/testing/                                         in-memory orchestrator and handler test kit (./testing)
src/prometheus/, src/otel/                           optional integrations with optional peer dependencies
examples/                                            hello (worker), client, pipelines (manifest generator)
conformance/worker/                                  worker image for cello's protocol conformance runner
test/                                                tests that span entry points; test/crd validates manifests against the pinned CRD, test/contract holds the pinned OpenAPI files
docs/adr/                                            architecture decision records
scripts/                                             deps-check.ts, pack-test.sh, conformance.sh, pin-cello.sh, crd-test.sh
cello.version                                        cello image tag the conformance job and CRD copy are pinned to
```

## Commands

`pnpm check | typecheck | lint | format | test | build | deps-check | pack-test | test:crd | conformance | conformance:negative | pin-cello` and `pnpm run docs` (`pnpm docs` alone is pnpm's own command)

Run `pnpm check` before declaring work done; it must pass.

## Hard guardrails

MUST / NEVER. Violations are bugs.

- **Core dependencies:** `package.json` has no `dependencies`. The core entry points use only Node globals and builtins. Third-party code lives only in `src/prometheus` and `src/otel` as optional peer dependencies, each introduced by an ADR.
- **Dev dependencies:** add only with `pnpm add -E -D` (exact versions) and justify in the PR description.
- **Protocol:** follow cello's `worker-v1.md`. Features negotiated at registration gate what the worker sends.
- **Secrets:** a credential never appears in a log, an error message or `toString`/`toJSON`/`inspect` output.
- **Timers:** use the global `setTimeout`/`clearTimeout` through `src/clock.ts`. NEVER `AbortSignal.timeout` or `node:timers/promises`: vitest fake timers do not control them.
- **Imports:** `src/` uses relative `.js` specifiers. `examples/`, `conformance/` and `scripts/` import the SDK through its package name.
- **Names:** NEVER create files or packages named `util`, `common`, `helpers`, `shared`, `misc`. Test-only support modules are `*.fixture.ts`.
- **Generated files:** `pnpm-lock.yaml` is changed only by pnpm; `test/crd/testdata/*.yaml` and `test/contract/testdata/*.yaml` only by `scripts/pin-cello.sh`.

## Readability & change hygiene

- Small PRs, one concern each; one commit per issue in an epic.
- Functions do one thing; early returns; no nested ternaries.
- Comments explain why, not what.
- Delete dead code; never comment it out.
- No TODOs without an issue link.
- Update `README.md` and `CHANGELOG.md` when commands, layout or user-visible behaviour change; record decisions as ADRs (copy `docs/adr/0000-template.md`).

## Conventions quick reference

- Error messages read `<area>: <op>: <detail>` (`worker: register: …`) and match `cello-sdk-go` text; log messages and keys are the Go SDK's, snake_case keys.
- TypeScript strict; no `any` (use `unknown` and narrow); explicit Vitest imports (`describe/it/expect/vi`), no globals.
- Runtime tests run the real worker against `FakeOrchestrator` under `vi.useFakeTimers` and advance with `vi.advanceTimersByTimeAsync`; table-driven tests use `it.each`.
