# cello-sdk-ts

TypeScript SDK for [Cello](https://github.com/cellodotdev/cello): write workers that handle pipeline tasks, declare pipelines in TypeScript, and call the orchestrator API.

## Requirements

- Node 24 or newer; the package is ESM only.
- No runtime dependencies.
- Worker protocol versions spoken: 1.0 and 1.1 ([`worker-v1.md`](https://github.com/cellodotdev/cello/blob/main/docs/protocol/worker-v1.md) is normative).

## Install

```sh
pnpm add -E @cellodotdev/cello-sdk
```

## Layout

| Entry point                       | Contents                                                          |
| --------------------------------- | ----------------------------------------------------------------- |
| `@cellodotdev/cello-sdk`          | worker runtime, orchestrator client, errors, credentials, logging |
| `@cellodotdev/cello-sdk/pipeline` | pipeline types, validation and manifest generation                |

## Workers

A worker is a process that registers with the orchestrator and handles the tasks of the task names it binds. The orchestrator URL comes from `CELLO_ORCHESTRATOR_URL`.

```ts
import { defineTask, runWorker } from '@cellodotdev/cello-sdk';

const greet = defineTask({
  name: 'greet',
  handler: (input: { name: string }) => `hello ${input.name}`,
});

process.exit(await runWorker({}, (worker) => worker.register(greet)));
```

`runWorker` is the whole `main`: it builds the `Worker`, runs it until SIGTERM or SIGINT, logs a terminal error as `worker stopped` and returns the exit status (0, or 2 for invalid options, a rejected registration or a lost session). `process.exit` ends the process even when a handler that ignored its signal still holds the event loop. `Worker.run(signal)` is the same without the process handling.

- **Delivery is at-least-once.** A task can run again after a lost session, a timeout or a deregistration, so handlers must be idempotent.
- **Session.** The worker registers (protocol 1.0 and 1.1 are negotiated), heartbeats, long-polls while it has free capacity, reports every result with retries, and registers again after the orchestrator forgot it. Registration failures with a network error or a 5xx are retried with a backoff from 1 s to 10 s; any other failure ends `run`. A 503 never ends the session: the worker repeats the call after the `Retry-After` the orchestrator sent (a poll that finds it shutting down waits at least 1 s, otherwise 5 s), and a result, upload or input fetch repeated after `Retry-After` does not use up one of its tries.
- **Outcomes.** A thrown error fails the task and the stage's retry policy decides what happens next. `nonRetryable(err)` or `throw new NonRetryableError(…)` ends the task whatever the policy, `throw new RetryError(message, { afterMs })` asks for another delivery without using up an attempt (`countAttempt: true` uses one up), and `throw new RateLimitError(message, { pauseMs })` does the same and pauses the stage's queue when the stage declares `rateLimit.pause`. They work through `new Error(…, { cause })` chains. When the orchestrator does not advertise the matching protocol 1.1 feature, the outcome is reported as a plain failure and a warning is logged.
- **Typed tasks.** `defineTask({ name, input, output, handler })` takes a [Standard Schema](https://standardschema.dev) (zod, valibot, arktype, …) or a plain validator function for the input and the output; the handler's types are inferred from them. Input that does not validate fails the task without retry and the handler is not called; an output that does not validate is never reported as succeeded. The reported message is `task <name>: invalid input: <n> issue(s): …` with only the shape of each path (`[0]` for an index, `*` for any key) and the library's issue code, because a validator's text and keys can quote the task's data; the full text goes to the log as a warning. `reportValidationMessages: true` reports the validator's own text instead, for a schema whose messages cannot hold data.
- **Never put task data in an error.** The message of a failed task is stored with the run and shown to everyone who may read it. Keep the task's input and output out of the messages of `NonRetryableError`, `RetryError` and the errors you throw; the SDK's own messages for undecodable input and unencodable output name no data either.
- **Context.** A handler receives `ctx.task` (id, attempt, `deadline`, trace context and, for pipeline tasks, run, pipeline, stage and batch position), `ctx.logger` (every line carries the worker, task and run) and `ctx.signal`. The signal aborts with a reason: `DeadlineExceededError` at the task deadline, `TaskStoppedError` when the orchestrator no longer assigns the task (run cancelled or timed out; the result is dropped), or `SessionLostError`. A task past its deadline is never reported: the orchestrator times it out itself, and the worker keeps its slot until the stop list names it. Code below a handler that is not passed `ctx` reads it with `currentTask()`, which returns the context of the handler in the current asynchronous call chain and is `undefined` outside one.
- **Shutdown.** On SIGTERM or SIGINT (`shutdownSignal()`) the worker stops polling, tells the orchestrator it is draining, lets running handlers finish for `drainTimeoutMs` (20 s by default, below Kubernetes' 30 s; `Infinity` waits without limit), aborts the rest with a `ShutdownError`, gives them 2 s to return and deregisters. Unfinished tasks go back to the queue without using up an attempt. A handler that ignores its signal is abandoned and its late value is never reported. `worker.onShutdown(cleanup)` adds cleanups that run once, in order, after every registration has deregistered; one that throws is logged and the next still runs.
- **Managed workers.** `CELLO_WORKER_DRAIN_TIMEOUT_SECONDS` (1 to 86400) overrides `drainTimeoutMs`, as orchestrator-managed Deployments set it to their pod's grace period less 10 seconds. `CELLO_WORKER_NAMESPACE` and `CELLO_WORKER_PIPELINE` scope the worker to one pipeline stage's queue and are sent as the registration `scope`; set both or neither, and a worker with neither takes the tasks of its names in every pipeline. The `scope` option sets the same scope in code; the variables win. The namespace must be a DNS-1123 label and the pipeline a DNS-1123 subdomain, or the worker is not built.
- **Large payloads.** An input stored by reference is fetched before the handler runs; an output too large for the result body is uploaded and reported by reference.

## Single-task workers and exit codes

`lifecycle: 'single-task'` is for Kubernetes Jobs (a complete worker is [`examples/single-task`](examples/single-task)): the worker needs capacity 1 and no `concurrency`, handles one task, and ends after the orchestrator accepted its result, without deregistering (the orchestrator already removed it). `run` resolves for a succeeded task and rejects with a `TaskFailedError` (`retryable`: `false` only for a failure that asked for no retry) otherwise. A lost session rejects with `SessionLostError`; a shutdown before the result rejects with `ShutdownError`.

`exitCode(error)` and `runWorker` map the outcome to a process status:

| Status | Constant                     | Meaning                                                                                                |
| ------ | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| 0      | `ExitCode.OK`                | the single task succeeded, or the long-running worker shut down                                        |
| 1      | `ExitCode.TASK_FAILED`       | the single task failed or asked for a retry; the orchestrator may deliver it again                     |
| 2      | `ExitCode.ERROR`             | invalid options or registration, a rejected registration, a lost session, a shutdown before the result |
| 3      | `ExitCode.TASK_FAILED_FINAL` | the single task failed without retry (`NonRetryableError`)                                             |

## Concurrency

The protocol gives each registration one capacity that all its task names share. `WorkerOptions.capacity` sets it for the tasks registered without a `concurrency`, and the environment variable `CELLO_WORKER_CAPACITY` (1 to 1024) overrides it, as orchestrator-managed Deployments set it. A task registered with `{ concurrency: n }` gets a registration of its own with capacity `n`:

```ts
worker.register(score, { concurrency: 4 }); // at most 4 score tasks at once
worker.register(fetch); // shares `capacity` with the other tasks that have no concurrency
```

A process runs at most `capacity + sum of concurrencies` tasks at once; across the cluster that is replicas times that, bounded per stage by `maxParallel`. A worker with concurrencies appears as several workers in `GET /v1/workers`. See [ADR 0002](docs/adr/0002-task-pools.md).

## Client

`Client` calls the orchestrator API: every operation of its OpenAPI files that a service needs (the table below). The URL comes from `CELLO_ORCHESTRATOR_URL`; every call takes an `AbortSignal` in its options.

| Method                                      | Operation          | Route                                        |
| ------------------------------------------- | ------------------ | -------------------------------------------- |
| `listPipelines(namespace?)`                 | `listPipelines`    | `GET /v1/pipelines`                          |
| `getPipeline(namespace, name)`              | `getPipeline`      | `GET /v1/pipelines/{namespace}/{name}`       |
| `triggerRun(namespace, pipeline, options?)` | `triggerRun`       | `POST /v1/pipelines/{namespace}/{name}/runs` |
| `listQueues(options?)`                      | `listQueues`       | `GET /v1/queues`                             |
| `listRuns(options?)`                        | `listRuns`         | `GET /v1/runs`                               |
| `getRun(runId)`, `waitRun(runId, options?)` | `getRun`           | `GET /v1/runs/{runId}`                       |
| `listRunEvents(runId, options?)`            | `listRunEvents`    | `GET /v1/runs/{runId}/events`                |
| `listRunTasks(runId, options?)`             | `listRunTasks`     | `GET /v1/runs/{runId}/tasks`                 |
| `cancelRun(runId)`                          | `cancelRun`        | `POST /v1/runs/{runId}/cancel`               |
| `retryRun(runId)`                           | `retryRun`         | `POST /v1/runs/{runId}/retry`                |
| `listAuditRecords(options?)`                | `listAuditRecords` | `GET /v1/audit`                              |
| `enqueueTask(name, options?)`               | `enqueueTask`      | `POST /v1/tasks`                             |
| `getTask(taskId)`                           | `getTask`          | `GET /v1/tasks/{taskId}`                     |
| `listWorkers(options?)`                     | `listWorkers`      | `GET /v1/workers`                            |

`src/client/contract.test.ts` checks the table against the OpenAPI files of the pinned cello version, so an operation cello adds or moves fails the test.

```ts
import { Client } from '@cellodotdev/cello-sdk';

const client = new Client();
const { run, created } = await client.triggerRun('prod', 'ingest', {
  input: { source: 's3://bucket/key' },
  idempotencyKey: 'ingest-2026-12-06',
});
const finished = await client.waitRun(run.id, { timeoutMs: 600_000 });
console.log(created, finished.state);
```

- `enqueueTask` is for development only: the orchestrator answers 404 `not_found` unless it runs with `DEV_BARE_TASKS=true`, and 403 unless the caller is cluster-wide. Start pipeline runs with `triggerRun`.
- `getTask` returns `input` and `output` only to callers on the orchestrator's payload allow list; without them the keys are absent (`'input' in task` is `false`), and a payload of `null` is `null`.
- A key or trace header of `triggerRun` that cannot be a header value (a line break, for example) throws before anything is sent.
- `created` is `false` when an `idempotencyKey` or `concurrencyKey` matched a run that already exists; that run is returned.
- `waitRun` polls immediately and every `intervalMs` (2 s), keeps polling through an unavailable orchestrator, and throws any other error. When `timeoutMs` elapses or its signal aborts it rejects with a `WaitRunError` that carries `lastRun`.
- Failures are `OrchestratorError`s; `retryAfterMs` carries the answer's `Retry-After`. `UnavailableError` (no response, or a 5xx) is worth retrying, and `waitRun` waits at least `retryAfterMs` after a 503. `RateLimitedError` (429) means nothing was done: wait `retryAfterMs` and send again, the SDK never repeats the call itself. `RejectedError` (any other 4xx) is not worth retrying, and `UnauthorizedError` (401), `ForbiddenError` (403), `NotFoundError` (404) and `ConflictError` (409) refine it.

## Pipelines

Declare pipelines in TypeScript and generate the `Pipeline` manifests cello applies (`cello.dev/v1alpha1`). The types are plain interfaces that mirror the CRD; `validatePipeline` checks the same rules the CRD applies, and the manifests are checked against the pinned CRD by `pnpm test:crd` (see [ADR 0004](docs/adr/0004-pipeline-manifests.md)).

```ts
import { pipelineMain, type Pipeline } from '@cellodotdev/cello-sdk/pipeline';

const pipelines: Pipeline[] = [
  {
    name: 'product-discovery',
    namespace: 'default',
    schedule: '*/15 * * * *',
    stages: [
      { name: 'discover', image: 'ghcr.io/example/product-discovery:0.1.0' },
      {
        name: 'enrich',
        image: 'ghcr.io/example/product-discovery:0.1.0',
        fanOut: 'PerItem',
        retry: { maxAttempts: 3, backoff: { type: 'Exponential', initial: '10s', max: '2m' } },
        worker: { replicas: { min: 1, max: 5 }, capacity: 4 },
      },
    ],
  },
];

process.exitCode = await pipelineMain(pipelines);
```

Generate manifests with a script that calls `pipelineMain` (a complete one is [`examples/pipelines`](examples/pipelines), which also declares a Job-mode stage, `shout`, served by the single-task worker of [`examples/single-task`](examples/single-task)):

```sh
node examples/pipelines/main.ts                     # print all documents to stdout
node examples/pipelines/main.ts -o deploy/pipelines # write one <namespace>.<name>.yaml per pipeline
```

`-o` writes one file per pipeline, named `<namespace>.<name>.yaml` (or `<name>.yaml` without a namespace). Validation or write errors exit 1, bad flags exit 2. Generated files start with `# Generated by cello-sdk-ts. DO NOT EDIT.`; change the declaration and regenerate. `renderPipelines(pipelines)` and `writePipelines(dir, pipelines)` do the same from code; both validate every pipeline first and throw a `PipelineValidationError` (`problems`) without writing anything.

### Field-to-manifest mapping

Each row is one TypeScript field. Paths are manifest paths; `[]` marks a list item. Optional fields are omitted from the manifest when they are `undefined` (or, for `suspend`, `false`, and for `labels`, `annotations` and `command`, empty).

| Interface        | Field                           | Manifest path                                        | Omitted when                                                     |
| ---------------- | ------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------- |
| `Pipeline`       | `name`                          | `metadata.name`                                      | never (required)                                                 |
| `Pipeline`       | `namespace`                     | `metadata.namespace`                                 | absent or empty                                                  |
| `Pipeline`       | `labels`                        | `metadata.labels`                                    | no entries                                                       |
| `Pipeline`       | `annotations`                   | `metadata.annotations`                               | no entries                                                       |
| `Pipeline`       | `schedule`                      | `spec.schedule`                                      | absent or empty                                                  |
| `Pipeline`       | `suspend`                       | `spec.suspend`                                       | absent or `false`                                                |
| `Pipeline`       | `historyLimit`                  | `spec.historyLimit`                                  | absent                                                           |
| `HistoryLimit`   | `succeeded`                     | `spec.historyLimit.succeeded`                        | absent                                                           |
| `HistoryLimit`   | `failed`                        | `spec.historyLimit.failed`                           | absent                                                           |
| `Pipeline`       | `concurrencyPolicy`             | `spec.concurrencyPolicy`                             | absent                                                           |
| `Pipeline`       | `runTimeout`                    | `spec.runTimeout`                                    | absent                                                           |
| `Pipeline`       | `stages`                        | `spec.stages[]`                                      | never (1 to 64 stages)                                           |
| `Stage`          | `name`                          | `spec.stages[].name`                                 | never (required)                                                 |
| `Stage`          | `image`                         | `spec.stages[].image`                                | never (required)                                                 |
| `Stage`          | `command`                       | `spec.stages[].command`                              | no entries                                                       |
| `Stage`          | `fanOut`                        | `spec.stages[].fanOut`                               | absent                                                           |
| `Stage`          | `batchSize`                     | `spec.stages[].batchSize`                            | absent                                                           |
| `Stage`          | `maxParallel`                   | `spec.stages[].maxParallel`                          | absent                                                           |
| `Stage`          | `retry`                         | `spec.stages[].retry`                                | absent                                                           |
| `Retry`          | `maxAttempts`                   | `spec.stages[].retry.maxAttempts`                    | never when `retry` is set                                        |
| `Retry`          | `backoff`                       | `spec.stages[].retry.backoff`                        | absent                                                           |
| `Backoff`        | `type`                          | `spec.stages[].retry.backoff.type`                   | never when `backoff` is set                                      |
| `Backoff`        | `initial`                       | `spec.stages[].retry.backoff.initial`                | never when `backoff` is set                                      |
| `Backoff`        | `max`                           | `spec.stages[].retry.backoff.max`                    | absent                                                           |
| `Stage`          | `failurePolicy`                 | `spec.stages[].failurePolicy`                        | absent                                                           |
| `Stage`          | `maxFailedPercent`              | `spec.stages[].maxFailedPercent`                     | absent                                                           |
| `Stage`          | `rateLimit`                     | `spec.stages[].rateLimit`                            | absent                                                           |
| `RateLimit`      | `max`                           | `spec.stages[].rateLimit.max`                        | absent                                                           |
| `RateLimit`      | `period`                        | `spec.stages[].rateLimit.period`                     | absent                                                           |
| `RateLimit`      | `pause`                         | `spec.stages[].rateLimit.pause`                      | absent                                                           |
| `RateLimitPause` | `initial`                       | `spec.stages[].rateLimit.pause.initial`              | never when `pause` is set                                        |
| `RateLimitPause` | `max`                           | `spec.stages[].rateLimit.pause.max`                  | never when `pause` is set                                        |
| `Stage`          | `timeout`                       | `spec.stages[].timeout`                              | absent                                                           |
| `Stage`          | `worker`                        | `spec.stages[].worker`                               | absent                                                           |
| `StageWorker`    | `mode`                          | `spec.stages[].worker.mode`                          | absent                                                           |
| `StageWorker`    | `replicas`                      | `spec.stages[].worker.replicas`                      | absent (required with mode `Deployment`, not allowed with `Job`) |
| `StageWorker`    | `replicas.min`                  | `spec.stages[].worker.replicas.min`                  | never when `replicas` is set                                     |
| `StageWorker`    | `replicas.max`                  | `spec.stages[].worker.replicas.max`                  | never when `replicas` is set                                     |
| `StageWorker`    | `capacity`                      | `spec.stages[].worker.capacity`                      | absent                                                           |
| `StageWorker`    | `env`                           | `spec.stages[].worker.env[]`                         | no entries                                                       |
| `StageWorker`    | `envFrom`                       | `spec.stages[].worker.envFrom[]`                     | no entries                                                       |
| `StageWorker`    | `resources`                     | `spec.stages[].worker.resources`                     | empty                                                            |
| `StageWorker`    | `serviceAccountName`            | `spec.stages[].worker.serviceAccountName`            | absent                                                           |
| `StageWorker`    | `imagePullSecrets`              | `spec.stages[].worker.imagePullSecrets[]`            | no entries                                                       |
| `StageWorker`    | `nodeSelector`                  | `spec.stages[].worker.nodeSelector`                  | no entries                                                       |
| `StageWorker`    | `tolerations`                   | `spec.stages[].worker.tolerations[]`                 | no entries                                                       |
| `StageWorker`    | `terminationGracePeriodSeconds` | `spec.stages[].worker.terminationGracePeriodSeconds` | absent                                                           |
| `StageWorker`    | `podLabels`                     | `spec.stages[].worker.podLabels`                     | no entries                                                       |
| `StageWorker`    | `podAnnotations`                | `spec.stages[].worker.podAnnotations`                | no entries                                                       |
| `StageWorker`    | `podSecurityContext`            | `spec.stages[].worker.podSecurityContext`            | empty                                                            |
| `StageWorker`    | `securityContext`               | `spec.stages[].worker.securityContext`               | empty                                                            |

The core/v1 objects inside `worker` (`env`, `envFrom`, `resources`, the tolerations and the two security contexts) are the interfaces of `@cellodotdev/cello-sdk/pipeline` that mirror the CRD field for field; their fields are written in the CRD's alphabetical order, and a boolean that is set is written even when it is `false`.

**Managed stages.** A stage with `worker` is run by the orchestrator. With the default mode `Deployment` the pool follows the queue between `replicas.min` and `replicas.max`; with `mode: 'Job'` the orchestrator starts one Job, and so one pod, per queued task, at most `maxParallel` at a time (`maxParallel` is required, `capacity` must be 1, `replicas` is not allowed, and the image's worker registers with the `single-task` lifecycle). The orchestrator hardens the pods by default (non-root, a read-only root filesystem, no capabilities); `podSecurityContext` and `securityContext` replace those defaults, they are not merged with them. Variable names in `env` and prefixes in `envFrom` that start with `CELLO_` are rejected, because the orchestrator sets those itself.

`fanOut: 'PerAvailableWorker'` is deprecated in cello (ADR-0005): the batch count depends on which workers are registered when the stage is queued. Use `PerItem` with `maxParallel`. `pipelineWarnings(pipeline)` lists such stages, and `pipelineMain` prints each as `warning: …` on standard error without changing the exit status.

Durations (`runTimeout`, `timeout`, `backoff.initial`, `backoff.max`, `period`, `pause.initial`, `pause.max`) are strings in Go's duration syntax, for example `"30s"`, `"5m"` or `"1h30m"`: at least one second and at most 32 characters. They are written to the manifest as given. `Stage.worker` needs a cello whose CRD has the stage `worker` block (every public release does).

## Testing handlers

`@cellodotdev/cello-sdk/testing` tests handlers without an orchestrator. `runTask` runs one task through a real worker against a fresh in-memory orchestrator and returns the result the orchestrator accepted, so a test covers registration, polling, schema validation and the result body, not just the handler function. It uses no network and takes milliseconds. The assertions work with any test runner:

```ts
import { describe, expect, it } from 'vitest';
import { NonRetryableError, RateLimitError, defineTask } from '@cellodotdev/cello-sdk';
import {
  assertFailed,
  assertRateLimited,
  assertSucceeded,
  runTask,
} from '@cellodotdev/cello-sdk/testing';
import { z } from 'zod';

const greet = defineTask({
  name: 'greet',
  input: z.object({ name: z.string() }),
  handler: (input) => `hello ${input.name}`,
});

describe('greet', () => {
  it('greets', async () => {
    const result = await runTask(greet, { input: { name: 'ada' } });
    expect(assertSucceeded(result)).toBe('hello ada');
  });

  it('fails invalid input without retry', async () => {
    assertFailed(await runTask(greet, { input: { name: 7 } }), { retryable: false });
  });
});
```

`runTask` options set the task the handler sees: `attempt`, `maxAttempts`, `deadline`, the run, pipeline, stage and batch position, and the trace context. `signal` aborts the handler's `ctx.signal` as well, to test how it ends when a run is cancelled. `assertSucceeded` returns the output; `assertFailed`, `assertRetry` and `assertRateLimited` check the status and, optionally, `retryable`, `countAttempt` and `retryAfterSeconds`. A handler that fails is a result, not a rejection: `runTask` rejects only when no result can arrive (an invalid task name, a worker that stopped, a task that timed out or was stopped).

`FakeOrchestrator` is the fake underneath, for tests that need more: several tasks, failures injected with `failNext`, a stopped task (`stop`), a forgotten session (`forgetWorkers`), the requests a worker made (`requests`) and payloads by reference (`maxPayloadBytes`). Pass its `url` and `fetch` to a `Worker` or a `Client`. Fake timers work: the SDK waits only with the global `setTimeout`.

The fake implements the worker routes of `worker-v1.md`: registration with version negotiation and the field rules, the heartbeat with the stop list, long-polling assignment (oldest first, up to the worker's capacity), results with the retry, non-retryable and stage-pause outcomes, task deadlines, drain, input and output payloads by reference, and deregistration. It is a protocol double, not a second orchestrator: it does not run pipelines or apply stage policies (retry backoff, rate limits, `maxParallel`), does not remove silent workers' tasks except through a heartbeat, does not filter assignments by a worker's registration `scope`, and does not implement `GET /v1/workers`. It advertises the nine features of protocol 1.1 and records the registration scope; `failNext` can answer 429 and 503 with a `Retry-After` header. Request bodies are capped at `maxInlineBytes`, and the output upload answers 413 without payload storage, as the orchestrator does.

## Observability

- **Logs.** `WorkerOptions.logger` (default: JSON lines on standard error, `jsonLogger()`; `silentLogger` discards) receives `registered`, `task claimed`, `task reported` (with `status`), `task released` (with `reason`: `stopped`, `session_lost`, `shutdown`, `deadline`, `input_gone`, `result_conflict`, `result_dropped`), `draining` and `deregistered` at info, and the problems at warn and error. Keys are snake_case: `worker_id` on every line of a registered session, `task_id`, `task_name`, `attempt` on task lines and, for tasks of a run, `run_id`, `namespace`, `pipeline` and `stage`. `ctx.logger` adds the same fields to the handler's own lines. A credential never appears in a log line.
- **Metrics.** `WorkerOptions.metrics` takes a `Metrics` (`taskStarted`, `taskFinished` with the reported status or `dropped`). `prometheusMetrics()` from `@cellodotdev/cello-sdk/prometheus` registers `cello_worker_task_results_total`, `cello_worker_task_duration_seconds` and `cello_worker_tasks_in_flight` with a `prom-client` registry.
- **Traces.** `WorkerOptions.interceptors` wrap every handler, validation included. `otelInterceptor()` from `@cellodotdev/cello-sdk/otel` starts a span per task as a child of the delivery's `traceparent`.
- **Error reporting.** `WorkerOptions.onFailure(error, task)` is awaited once for every result sent as failed, before it is sent, for reporters such as Sentry. It is not called for a retry; a throw is logged and the result is still sent.

```ts
import { Worker } from '@cellodotdev/cello-sdk';
import { otelInterceptor } from '@cellodotdev/cello-sdk/otel';
import { prometheusMetrics } from '@cellodotdev/cello-sdk/prometheus';

const worker = new Worker({
  metrics: prometheusMetrics(),
  interceptors: [otelInterceptor()],
  onFailure: (error, task) => reporter.captureException(error, { tags: { task: task.name } }),
});
```

`prom-client` (`>=15.1.0 <16`) and `@opentelemetry/api` (`^1.9.0`) are optional peer dependencies: install the ones you use. The core never loads them ([ADR 0003](docs/adr/0003-optional-integrations.md)).

## Authentication

Workers and the client send `Authorization: Bearer <token>` with every request when a credential source is configured. `WorkerOptions.credentials` and `ClientOptions.credentials` take a `CredentialSource`; when absent they use `credentialsFromEnv()`, and `null` sends nothing whatever the environment says:

| Source               | Configured by                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `tokenFile(path)`    | `CELLO_TOKEN_FILE`; read on every request, so a rotated projected ServiceAccount token is picked up |
| `staticToken(token)` | `CELLO_TOKEN` (the file wins when both are set)                                                     |

With neither variable set no `Authorization` header is sent. A token is never logged or put in an error message; `staticToken` prints as `REDACTED` through `toString`, `JSON.stringify` and `util.inspect`. A 401 or 403 is an `UnauthorizedError` or `ForbiddenError` and is never retried: a worker whose registration is refused rejects `run` with the error, and one whose heartbeat or poll is refused ends its session with it (running handlers see it as `ctx.signal.reason`).

Cello's authentication model is described in its [ADR-0014](https://github.com/cellodotdev/cello/blob/main/docs/adr/0014-authentication-and-authorization.md). The header and the two environment variables live in one place (`src/transport.ts` and `src/credentials.ts`), so they can change with a new SDK version.

## Conformance

Cello ships a black-box conformance runner for the worker protocol ([`worker-v1.md`](https://github.com/cellodotdev/cello/blob/main/docs/protocol/worker-v1.md), "Conformance suite"). The `conformance` CI job runs it against [`conformance/worker`](conformance/worker), a worker built from this package, and fails when any of the eleven scenarios fails. The scenario report is uploaded as the workflow artifact `conformance-report`, and the job is a required check on pull requests.

- **The pin.** `cello.version` holds the cello image tag (today `0.3.0`, a cello release). The job pulls `ghcr.io/cellodotdev/cello-orchestrator:<tag>` and `ghcr.io/cellodotdev/cello-conformance:<tag>`. The Pipeline CRD in `test/crd/testdata` is pinned to the same version.
- **Run it locally** (Docker running): `pnpm conformance`. To build cello from a checkout at the pinned version: `CELLO_SRC=../cello pnpm conformance`. Reports land in `.build/conformance/`.
- **The negative runs.** `pnpm conformance:negative` runs the worker with a fault from `conformance/worker/faults.ts` and passes only when the runner reports the matching failure: `CONFORMANCE_FAULT=no-heartbeat` (it never heartbeats) must fail `heartbeat`, and `CONFORMANCE_FAULT=bad-result` (its results have a misnamed `status` field) must fail `result`. They prove the suite catches a broken worker.
- **Bump the pin.** Check out cello at the new version and run `pnpm pin-cello <tag> <checkout>`. It checks that the checkout is at the tag, writes `cello.version` and copies the CRD and the two OpenAPI files (`orchestrator-v1.openapi.yaml`, `worker-v1.openapi.yaml`) the client is checked against. `pnpm pin-cello --check <tag> <checkout>` only verifies that the three copies equal the checkout's. Review the diff of `test/crd/testdata` and `test/contract/testdata`, then run `pnpm check`, `pnpm test:crd` and `pnpm conformance`.

## Commands

| Command                           | Does                                                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                      | typecheck, lint, test, build, dependency check                                                                                    |
| `pnpm format`                     | format the code with Prettier                                                                                                     |
| `pnpm pack-test`                  | pack the package and check it from a clean consumer project                                                                       |
| `pnpm test:crd`                   | validate generated manifests against the pinned Pipeline CRD in a kind cluster (needs Docker; `KEEP_CLUSTER=1` keeps the cluster) |
| `pnpm pin-cello <tag> <checkout>` | pin the cello version in `cello.version` and refresh the CRD and OpenAPI copies                                                   |

Tools (Node 24.22.3, pnpm 12.23.0, kind, kubectl) come from [mise](https://mise.jdx.dev): run `mise install`.

## Compatibility

| SDK version | Worker protocol | Tested against cello | Pipeline CRD         |
| ----------- | --------------- | -------------------- | -------------------- |
| `0.4.0`     | 1.0, 1.1        | `0.3.0`              | `cello.dev/v1alpha1` |
| `0.3.0`     | 1.0, 1.1        | `0.3.0`              | `cello.dev/v1alpha1` |

The worker runtime offers both protocol versions at registration and uses what the orchestrator selects; features that need 1.1 are used only when the register response advertises them. The "tested against" column is `cello.version`, the build the conformance job and the CRD copy in `test/crd` are pinned to. Cello's [version compatibility policy](https://github.com/cellodotdev/cello/blob/main/docs/compatibility.md) governs what a cello release may change.

## Releasing

Versions follow [Semantic Versioning](https://semver.org/); before `1.0.0` a minor version may change the API. Move the `[Unreleased]` entries of `CHANGELOG.md` under a heading for the new version (`## [X.Y.Z] - <date>`), set `version` in `package.json` to `X.Y.Z`, then tag the commit on `main`: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `Release` workflow:

1. runs the whole of CI (`check`, `crd` and `conformance`) for the tagged commit and stops there when anything fails;
2. checks that `package.json` has the version of the tag and that `CHANGELOG.md` has a heading for it (a pre-release tag such as `v0.1.0-rc.1` needs the heading of `0.1.0`);
3. builds, runs `pnpm pack-test` and `pnpm run docs`;
4. publishes `@cellodotdev/cello-sdk` to npmjs.org with npm trusted publishing (OIDC) and a provenance statement (`--tag next` for a pre-release tag);
5. creates a GitHub Release with generated notes, marked as a pre-release when the tag has a suffix, and attaches the exact tarball, its SHA-256 and the API documentation (`cello-sdk-<version>-api-docs.tar.gz`).

`pnpm add -E @cellodotdev/cello-sdk@X.Y.Z` installs it.

**Provenance.** Every version is published from the tag workflow with an npm provenance statement that links the package to its commit and workflow run.

**API documentation.** TypeDoc output is attached to each GitHub Release.

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright 2026 The Cello Authors.
