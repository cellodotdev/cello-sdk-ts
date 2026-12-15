# 0002. One registration per task with its own concurrency

- Status: Accepted
- Date: 2026-12-06

## Context

Services run several task names in one process and want a different concurrency for each: eight stages in one worker, four of them for one expensive task. Worker protocol 1.1 has one `capacity` per registration (1 to 1024), checked by the orchestrator at claim time as `capacity - assigned`. It has no field for a per-task capacity, and the SDK does not redefine the protocol (ADR 0001).

The issue asks for a default concurrency of 1 per task. Because the protocol has one capacity per registration, tasks that do not name a concurrency share the worker's capacity instead; a service that wants "every stage 1, scoring 4" registers every stage with `{ concurrency: 1 }` and scoring with `{ concurrency: 4 }`.

## Decision

- `WorkerOptions.capacity` (overridden by `CELLO_WORKER_CAPACITY`, which orchestrator-managed Deployments inject) is the capacity of the shared registration. It lists every task name registered without a `concurrency`.
- `worker.register(definition, { concurrency: n })` gives a task name a registration of its own with `capacity: n` and `tasks: [name]`. Each registration (a pool) registers, heartbeats, polls, re-registers and drains on its own, under the same worker name. More than 64 names in the shared pool is an error, because a registration lists at most 64.
- A process runs at most `capacity + sum(concurrency)` tasks at once. Across the cluster that is `replicas × (capacity + sum(concurrency))`, capped per stage by the stage's `maxParallel`.
- A worker with a `concurrency` is several workers in `GET /v1/workers`. The conformance worker registers exactly once, so it uses none.

## Consequences

- The limit is enforced by the orchestrator, not by a semaphore in the SDK: a task the worker has no slot for is never assigned to it, so it cannot sit in the worker's memory while a lost delivery clock runs.
- A future protocol field for per-task capacity would let the pools collapse into one registration without changing `register`.
- The `single-task` lifecycle needs capacity 1 and a single registration, so it rejects `concurrency`.
