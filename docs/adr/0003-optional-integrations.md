# 0003. Optional integrations as entry points with optional peers

- Status: Accepted
- Date: 2026-12-06

## Context

Workers run in services that already expose Prometheus metrics and OpenTelemetry traces. The core must stay free of runtime dependencies (ADR 0001), so it cannot import `prom-client` or `@opentelemetry/api`. It needs a way to hand task events to whatever metrics and tracing systems the service uses, and protocol 1.1 puts the W3C `traceparent` and `tracestate` of each delivery on the task.

`cello-sdk-go` solves this with nested Go modules (`contrib/celloprom`, `contrib/cellootel`, its ADRs 0003 and 0004). An npm package can do it with one package and subpath exports.

## Decision

- The core defines `Metrics` (`taskStarted`, `taskFinished`) and `Interceptor` (a wrapper around the registered handler that sees the task context and can change it), both optional in `WorkerOptions`, and exposes `Task.traceparent` and `Task.tracestate`.
- `@cellodotdev/cello-sdk/prometheus` exports `prometheusMetrics(registry?)`, which registers `cello_worker_task_results_total{task_name,status}`, `cello_worker_task_duration_seconds{task_name,status}` and `cello_worker_tasks_in_flight{task_name}`.
- `@cellodotdev/cello-sdk/otel` exports `otelInterceptor({ tracerProvider? })`, which starts a consumer span `handle <task name>` as a child of the delivery's `traceparent` and records handler errors. It parses `traceparent` itself instead of using a propagator, so it needs only `@opentelemetry/api`.
- `prom-client` (`>=15.1.0 <16`) and `@opentelemetry/api` (`^1.9.0`) are `peerDependencies`, both `optional` in `peerDependenciesMeta`. `scripts/deps-check.ts` allows exactly these two, and the `no-restricted-imports` rule in `eslint.config.mjs` lets only `src/prometheus` and `src/otel` import them. The core never imports the entry points.
- `scripts/pack-test.sh` proves the isolation on the packed tarball: in a clean consumer, importing the root works without the peers while importing `./prometheus` or `./otel` fails with `ERR_MODULE_NOT_FOUND` naming the missing peer, and with the peers installed both import, typecheck and run.

## Consequences

- One package is published and versioned; consumers already own `prom-client` and OpenTelemetry, so no second copy is installed.
- A consumer who uses neither never loads the dependency.
- The adapters follow the SDK's version; a breaking change of `prom-client` or the OpenTelemetry API needs a peer range change in a new SDK version.
- Labels are bounded by task names and four statuses, so cardinality does not grow with traffic.
- A redelivery appears as a sibling span in the run's trace. Cello does not export traces itself yet; until it does, the spans hang under the trace id the run carries.
