import { silentLogger } from '../logger.js';
import type { Interceptor } from '../worker/options.js';
import type { TaskDefinition } from '../worker/define.js';
import { Worker } from '../worker/worker.js';
import { FakeOrchestrator } from './orchestrator.js';
import type { TaskResult } from './task.js';

/** The task {@link runTask} queues. Omitted fields get defaults. */
export interface RunTaskOptions {
  /** The task input, JSON-encoded. Default `null`. */
  input?: unknown;
  /** The attempt the handler sees. Default 1. */
  attempt?: number;
  /** Default 1. */
  maxAttempts?: number;
  /** The task deadline, as the handler sees it in `ctx.task.deadline`. */
  deadline?: Date;
  /** Aborts the handler's `ctx.signal` as well, to test how it ends when a run is cancelled. */
  signal?: AbortSignal;
  /** When set, the task is a pipeline task and carries the origin fields. */
  runId?: string;
  namespace?: string;
  pipeline?: string;
  stageIndex?: number;
  batchIndex?: number;
  batchCount?: number;
  traceparent?: string;
  tracestate?: string;
  /** The features the orchestrator advertises. Default: all eight of protocol 1.1. */
  features?: string[];
}

/**
 * Runs one task through a real worker against a fresh in-memory orchestrator: it builds the
 * worker, registers `definition`, queues the task, waits until the orchestrator accepted a result
 * for it, shuts the worker down and returns the result. The worker path is exercised:
 * registration, polling, schema validation, the result body and the drain. No network is used and
 * it takes milliseconds.
 *
 * The result of a handler that fails is a {@link TaskResult} with status `failed` (see
 * `assertFailed`), not a rejection. It rejects when no result can arrive: the worker could not
 * start (an invalid task name), the worker stopped, or the task ended without a result because
 * it timed out or was stopped; the message names the reason.
 *
 * @example
 * ```ts
 * const result = await runTask(greet, { input: { name: 'ada' } });
 * expect(assertSucceeded(result)).toEqual('hello ada');
 * ```
 */
export async function runTask<In, Out>(
  definition: TaskDefinition<In, Out>,
  options: RunTaskOptions = {},
): Promise<TaskResult> {
  const orchestrator = new FakeOrchestrator(
    options.features === undefined ? {} : { features: options.features },
  );
  const { signal } = options;
  const interceptors: Interceptor[] =
    signal === undefined
      ? []
      : [(ctx, next) => next({ ...ctx, signal: AbortSignal.any([ctx.signal, signal]) })];
  const worker = new Worker({
    baseUrl: orchestrator.url,
    fetch: orchestrator.fetch,
    logger: silentLogger,
    credentials: null,
    drainTimeoutMs: 1_000, // a handler that ignores its signal must not hold the test for 20 s
    interceptors,
  }).register(definition);

  const shutdown = new AbortController();
  const finished = worker.run(shutdown.signal).then(
    () => ({ error: undefined as unknown }),
    (error: unknown) => ({ error }),
  );
  const id = orchestrator.enqueue({
    name: definition.name,
    input: options.input ?? null,
    attempt: options.attempt ?? 1,
    maxAttempts: options.maxAttempts ?? 1,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
    ...(options.pipeline === undefined ? {} : { pipeline: options.pipeline }),
    ...(options.stageIndex === undefined ? {} : { stageIndex: options.stageIndex }),
    ...(options.batchIndex === undefined ? {} : { batchIndex: options.batchIndex }),
    ...(options.batchCount === undefined ? {} : { batchCount: options.batchCount }),
    ...(options.traceparent === undefined ? {} : { traceparent: options.traceparent }),
    ...(options.tracestate === undefined ? {} : { tracestate: options.tracestate }),
  });

  let result: TaskResult | undefined;
  let waitError: unknown;
  try {
    result = await waitForResult(orchestrator, id, finished);
  } catch (error) {
    waitError = error;
  }

  shutdown.abort();
  const { error: runError } = await finished;
  if (waitError !== undefined) {
    throw waitError instanceof Error ? waitError : new Error(errorText(waitError));
  }
  if (runError !== undefined) {
    throw new Error(`testing: worker stopped: ${errorText(runError)}`, { cause: runError });
  }
  return result as TaskResult;
}

/**
 * Blocks until the orchestrator holds a result for the task, the task left the assigned state
 * without one, or the worker stopped.
 */
async function waitForResult(
  orchestrator: FakeOrchestrator,
  id: string,
  workerDone: Promise<{ error: unknown }>,
): Promise<TaskResult> {
  let workerOutcome: { error: unknown } | undefined;
  void workerDone.then((outcome) => {
    workerOutcome = outcome;
  });
  for (;;) {
    const found = orchestrator.results().find((r) => r.taskId === id);
    if (found !== undefined) return found;
    const info = orchestrator.taskInfo(id);
    if (info !== undefined && info.deliveries > 0 && info.state !== 'assigned') {
      let reason = 'released back to the queue';
      if (info.error !== '') reason = info.error;
      else if (info.state === 'cancelled') reason = 'stopped by the orchestrator';
      throw new Error(`testing: task "${info.name}" ended without a result: ${reason}`);
    }
    if (workerOutcome !== undefined) {
      const { error } = workerOutcome;
      const reason = error === undefined ? 'worker returned' : errorText(error);
      throw new Error(
        `testing: worker stopped before task "${info?.name ?? id}" had a result: ${reason}`,
        { cause: error },
      );
    }
    await Promise.race([orchestrator.waitChange(), workerDone]);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
