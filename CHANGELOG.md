# Changelog

All notable changes to this package are recorded here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-16

### Added

- Examples: `examples/single-task`, a worker for a Job-mode stage, and a `shout` pipeline with a Job-mode stage in `examples/pipelines`.
- `currentTask()` returns the `TaskContext` of the handler that runs in the current asynchronous call chain, for code below a handler that is not passed `ctx`; `undefined` outside a handler.
- Client: `getPipeline`, `listQueues`, `listRunEvents`, `listRunTasks`, `retryRun`, `listAuditRecords`, `enqueueTask`, `getTask` and `listWorkers`, with their types (`PipelineDetail`, `Queue`, `RunEvent`, `RunTask`, `AuditRecord`, `TaskInfo`, `WorkerInfo`, …). A key or trace header of `triggerRun` that cannot be a header value is rejected before the request is sent. The client is checked against the OpenAPI files of the pinned cello version, which `scripts/pin-cello.sh` now copies and checks.
- Pipelines: the full stage `worker` block of the CRD. `StageWorker` gains `mode` (`Deployment` or `Job`), `env`, `envFrom`, `resources`, `serviceAccountName`, `imagePullSecrets`, `nodeSelector`, `tolerations`, `terminationGracePeriodSeconds`, `podLabels`, `podAnnotations`, `podSecurityContext` and `securityContext`, with the core/v1 types they use; `replicas` is optional (not allowed with mode `Job`). `validatePipeline` checks the new fields as cello's Rust SDK does, and `pipelineWarnings` and `pipelineMain` report the deprecated `fanOut: PerAvailableWorker`.
- `OrchestratorError.retryAfterMs`, the `Retry-After` header in milliseconds. The worker repeats a 503 after that delay (registration, heartbeat, poll, result, upload, input fetch; a repeated 503 with the header does not use up a try), and `Client.waitRun` waits at least that long.
- The fake orchestrator advertises `queue-scope`, validates and records the registration `scope`, and `failNext` can answer 429 and 503 with a `Retry-After` header (`FailNextOptions`).
- `WorkerOptions.scope` sets the queue scope in code. The scope, from the option or from `CELLO_WORKER_NAMESPACE` and `CELLO_WORKER_PIPELINE`, is checked: the namespace must be a DNS-1123 label and the pipeline a DNS-1123 subdomain.

### Changed

- Validation messages are a summary by default: `task <name>: invalid input: <n> issue(s): …` with the shape of each path and the library's issue code, never a validator's text or a key of the data. The validator's text is logged as a warning; `TaskDefinition.reportValidationMessages` opts back in. The messages for input that is not JSON and for an output that does not encode no longer quote the engine's text.
- A 429 answer is a `RateLimitedError`, no longer a `RejectedError`: nothing was done, and the caller decides when to send again.
- The test kit's `FakeOrchestrator` answers an injected 401 with the code `unauthenticated`, as the worker protocol says (it was `unauthorized`), and advertises nine features instead of eight.
- `scripts/pin-cello.sh` also pins cello's two OpenAPI files, and `--check` fails when any of the three pinned files differs from the checkout.

## [0.3.0] - 2026-12-14

### Changed

- Published to npmjs.org as `@cellodotdev/cello-sdk` with provenance; open source under the Apache License 2.0. The OpenTelemetry tracer name is `@cellodotdev/cello-sdk/otel`.

## [0.2.0] - 2026-12-07

### Added

- Queue scope: `CELLO_WORKER_NAMESPACE` and `CELLO_WORKER_PIPELINE` scope the worker to one pipeline stage's queue and are sent as the registration `scope`. Set both or neither; a worker with neither takes the tasks of its names in every pipeline.
- `CELLO_WORKER_DRAIN_TIMEOUT_SECONDS` (1 to 86400) overrides `drainTimeoutMs`, as orchestrator-managed Deployments set it.

## [0.1.0] - 2026-12-06

First release.

### Added

- Worker runtime (`Worker`, `runWorker`): registration with protocol 1.0 and 1.1 negotiation, heartbeats with the stop list, long polling, results with retry, payloads by reference, session loss and re-registration.
- Typed tasks (`defineTask`): Standard Schema (zod, valibot, arktype) or plain function validators for the input and the output, with the handler's types inferred.
- Outcomes: `NonRetryableError`, `RetryError` and `RateLimitError`, used only when the orchestrator advertises the matching feature.
- Task metadata, deadlines and cancellation: `Task` fields, and handler signals that abort with a reason (`DeadlineExceededError`, `TaskStoppedError`, `SessionLostError`, `ShutdownError`).
- Task pools: `WorkerOptions.capacity`, `CELLO_WORKER_CAPACITY` and per-task `concurrency`.
- Graceful drain and shutdown with `shutdownSignal`, `drainTimeoutMs` and `Worker.onShutdown`.
- Single-task lifecycle with `exitCode` and `ExitCode`, including a distinct status (3) for a task that failed without retry.
- Pipelines (`/pipeline`): interfaces that mirror the Pipeline CRD, `validatePipeline` with manifest field paths, YAML manifest generation (`renderPipelines`, `writePipelines`, `pipelineMain`); manifests are checked against the pinned CRD in a kind cluster (`pnpm test:crd`).
- Orchestrator client (`Client`): trigger, get, wait for, cancel and list runs; list pipelines.
- Credentials: `tokenFile`, `staticToken`, `CELLO_TOKEN_FILE` and `CELLO_TOKEN`; typed `UnauthorizedError` and `ForbiddenError`.
- Observability: structured logs, `Metrics`, interceptors and `onFailure`; the optional entry points `/prometheus` (Prometheus metrics) and `/otel` (OpenTelemetry tracing).
- Test kit (`/testing`): in-memory `FakeOrchestrator`, `runTask` and the assertions.
- Conformance: a worker image that passes cello's protocol conformance suite, run in CI against the version in `cello.version`, with two negative runs.

[Unreleased]: https://github.com/cellodotdev/cello-sdk-ts/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/cellodotdev/cello-sdk-ts/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/cellodotdev/cello-sdk-ts/releases/tag/v0.3.0
