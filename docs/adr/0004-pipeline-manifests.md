# 0004. Pipeline manifests are declared in TypeScript and checked against the pinned CRD

- Status: Accepted
- Date: 2026-12-06

## Context

Cello runs pipelines declared as `Pipeline` custom resources (`cello.dev/v1alpha1`). TypeScript services want to declare them next to the code that owns them, with the same schedule, concurrency and worker counts, and to generate the manifests for GitOps. The declaration must not drift from what the orchestrator accepts.

This is the TypeScript counterpart of `cello-sdk-go` ADR 0005.

## Decision

- `@cellodotdev/cello-sdk/pipeline` declares pipelines as plain object literals typed by interfaces that mirror the CRD: `Pipeline`, `Stage`, `StageWorker`, `Retry`, `Backoff`, `RateLimit`, `RateLimitPause`, `HistoryLimit`. Each field maps to one manifest path; the mapping is in the "Pipelines" section of `README.md`. Interfaces were chosen over a fluent builder because they map one to one to manifest fields and have nothing to keep in sync.
- Durations are strings in Go's `time.ParseDuration` syntax (`30s`, `5m`, `1h30m`) and are written to the manifest as given, so the manifest says what the author wrote. `validatePipeline` parses them to apply the CRD's rules: at least one second, at most 32 characters, and `max` at least `initial`.
- `validatePipeline` checks the CRD's schema markers and CEL rules in TypeScript, plus Kubernetes' rules for label and annotation keys and label values, and reports every violation as `pipeline: <name>: <manifest path>: <problem>`, so a bad pipeline fails before anything is written. A string with a lone surrogate is a problem: it has no UTF-8 encoding.
- Manifests are rendered by a small built-in YAML writer for the fixed manifest shape. The core takes no dependencies (ADR 0001), so no YAML library is used. Every string is a double-quoted JSON string literal, which is valid YAML and keeps values such as `yes` or strings with newlines from changing meaning; the characters that YAML and terminals render invisibly are escaped.
- Cron expressions are parsed by the SDK against the bounds of robfig/cron's standard parser, which cello uses (`cron.ParseStandard`). The `?` wildcard is accepted in every field because that parser accepts it. Descriptors such as `@hourly` and time zone prefixes (`TZ=`, `CRON_TZ=`) are rejected: the SDK emits plain UTC expressions only.
- The CRD's schema and CEL rules are checked by a real API server: `scripts/crd-test.sh` (`pnpm test:crd`) starts a kind cluster, installs the pinned CRD and sends each generated manifest through `kubectl create --dry-run=server --validate=strict`. `cello-sdk-go` does the same with envtest; kind needs no Go toolchain and runs the same API server code, CEL included. The suite fails, not skips, without a cluster. It runs in its own CI job, outside `pnpm check`, so the default check needs no Docker.
- The Kubernetes types embedded in the stage `worker` block (`EnvVar`, `ResourceRequirements`, `Toleration`, the two security contexts and what they contain) are hand-written interfaces in `src/pipeline/core-v1.ts`, mirrored field for field from the pinned CRD, because the core takes no dependency (ADR 0001). `test/crd` applies a manifest that sets every one of them, and a job-mode manifest, so a field the SDK writes that the CRD does not know fails there.
- The pinned CRD is `test/crd/testdata/cello.dev_pipelines.yaml`, a byte copy of cello's CRD at the version in `cello.version`. `scripts/pin-cello.sh <tag> <checkout>` verifies that the checkout is at the tag, writes `cello.version` and copies the CRD. The tag is a cello release or a `main` image tag (`sha-<7 hex>`).

## Consequences

- A pipeline the SDK generates is accepted by the pinned CRD, and the test fails when an SDK change or a CRD bump breaks that.
- The `core-v1.ts` interfaces have to be updated by hand when a CRD bump adds a field to the `worker` block; the test that sets every field is where it shows.
- The cron validator duplicates a small part of robfig/cron's grammar. The CRD only requires a non-empty schedule, so the API server does not check it; a table test covers the grammar, and a change in cello's parser has to be copied over by hand when the pin moves.
- A duration is written as the author typed it, so `90s` and `1m30s` produce different manifests that mean the same; the Go SDK normalises through `time.Duration.String()`.
- Upgrading cello is one command plus a test run, and a CRD change that rejects existing SDK output surfaces in `pnpm test:crd`.
