import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type Interceptor,
  type Metrics,
  NonRetryableError,
  RetryError,
  type Task,
  type TaskStatus,
  defineTask,
} from '../index.js';
import { sleep } from '../clock.js';
import { FakeOrchestrator, type FakeOrchestratorOptions } from '../testing/orchestrator.js';
import type { FakeTask } from '../testing/task.js';
import type { WorkerOptions } from './options.js';
import {
  captureLogger,
  startWorker,
  until,
  useFakeClock,
  type LogRecord,
} from './session.fixture.js';
import type { TaskDefinition } from './define.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** Runs one task through a worker and returns once its result was accepted or it was dropped. */
async function runOne<In, Out>(
  definition: TaskDefinition<In, Out>,
  options: {
    task?: Partial<FakeTask>;
    worker?: WorkerOptions;
    orchestrator?: FakeOrchestratorOptions;
    done?: (orchestrator: FakeOrchestrator, records: LogRecord[]) => boolean;
    before?: (orchestrator: FakeOrchestrator) => void;
  } = {},
) {
  const orchestrator = new FakeOrchestrator(options.orchestrator);
  const { logger, records } = captureLogger();
  options.before?.(orchestrator);
  orchestrator.enqueue({ name: definition.name, ...options.task });
  const started = startWorker(orchestrator, { logger, ...options.worker }, (w) =>
    w.register(definition),
  );
  await until(() => options.done?.(orchestrator, records) ?? orchestrator.results().length === 1);
  await started.stop();
  return { orchestrator, records };
}

describe('logs', () => {
  it('carries the run, pipeline, stage, task and attempt on the task lines', async () => {
    const task = defineTask({ name: 'extract', handler: () => 'ok' });
    const { orchestrator, records } = await runOne(task, {
      task: { runId: 'run-1', namespace: 'prod', pipeline: 'ingest', attempt: 3, maxAttempts: 5 },
    });
    const workerId = orchestrator.registrations()[0]?.workerId;
    const taskId = orchestrator.results()[0]?.taskId;
    const expected = {
      worker_id: workerId,
      task_id: taskId,
      task_name: 'extract',
      attempt: 3,
      run_id: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stage: 'extract',
    };
    const claimed = records.find((r) => r.msg === 'task claimed');
    const reported = records.find((r) => r.msg === 'task reported');
    expect(claimed).toMatchObject({ level: 'info', fields: expected });
    expect(reported).toMatchObject({ level: 'info', fields: { ...expected, status: 'succeeded' } });
    expect(records.find((r) => r.msg === 'registered')).toMatchObject({
      level: 'info',
      fields: { worker_id: workerId, tasks: ['extract'], capacity: 1, protocol_version: '1.1' },
    });
    expect(records.some((r) => r.msg === 'deregistered')).toBe(true);
  });

  it('leaves the run fields out for a task queued directly', async () => {
    const task = defineTask({ name: 'extract', handler: () => 'ok' });
    const { records } = await runOne(task);
    const claimed = records.find((r) => r.msg === 'task claimed');
    expect(claimed?.fields).not.toHaveProperty('run_id');
    expect(claimed?.fields).toHaveProperty('task_id');
  });
});

describe('metrics', () => {
  function recorder() {
    const events: string[] = [];
    const metrics: Metrics = {
      taskStarted: (name) => events.push(`start ${name}`),
      taskFinished: (name, status, durationMs) =>
        events.push(`finish ${name} ${status} ${durationMs}`),
    };
    return { events, metrics };
  }

  it.each([
    ['succeeded', () => 'ok', 'succeeded'],
    [
      'failed',
      () => {
        throw new Error('boom');
      },
      'failed',
    ],
    [
      'retry',
      () => {
        throw new RetryError('later', { afterMs: 60_000 });
      },
      'retry',
    ],
  ] satisfies [string, () => unknown, TaskStatus][])(
    'reports %s with its duration',
    async (_name, handler, status) => {
      const { events, metrics } = recorder();
      const task = defineTask({
        name: 'work',
        handler: async () => {
          await sleep(1_500);
          return handler();
        },
      });
      await runOne(task, {
        worker: { metrics },
        task: { maxAttempts: status === 'retry' ? 3 : 1 },
      });
      expect(events).toEqual(['start work', `finish work ${status} 1500`]);
    },
  );

  it('reports dropped when the orchestrator refused the result', async () => {
    const { events, metrics } = recorder();
    const task = defineTask({ name: 'work', handler: () => 'ok' });
    await runOne(task, {
      worker: { metrics },
      before: (o) => o.failNext('POST', '/result', 1, 409),
      done: (_o, records) => records.some((r) => r.msg === 'task released'),
    });
    expect(events).toEqual(['start work', expect.stringMatching(/^finish work dropped \d+$/)]);
  });

  it('reports dropped when the task was stopped by the orchestrator', async () => {
    const { events, metrics } = recorder();
    const orchestrator = new FakeOrchestrator();
    const id = orchestrator.enqueue({ name: 'work' });
    const task = defineTask({
      name: 'work',
      handler: (_input, ctx) =>
        new Promise<null>((resolve) => ctx.signal.addEventListener('abort', () => resolve(null))),
    });
    const started = startWorker(orchestrator, { metrics }, (w) => w.register(task));
    await until(() => events.length === 1);
    orchestrator.stop(id);
    await until(() => events.length === 2);
    await started.stop();
    expect(events[1]).toMatch(/^finish work dropped \d+$/);
  });
});

describe('onFailure', () => {
  it('is called once with the error and the task before a failed result is sent', async () => {
    const calls: { error: unknown; task: Task; resultsSoFar: number }[] = [];
    const boom = new Error('boom');
    const task = defineTask({
      name: 'work',
      handler: () => {
        throw boom;
      },
    });
    let fake: FakeOrchestrator | undefined;
    const { orchestrator } = await runOne(task, {
      before: (o) => {
        fake = o;
      },
      worker: {
        onFailure: (error, t) => {
          calls.push({ error, task: t, resultsSoFar: fake?.results().length ?? -1 });
        },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.error).toBe(boom);
    expect(calls[0]?.task).toMatchObject({ name: 'work', attempt: 1 });
    expect(calls[0]?.resultsSoFar).toBe(0);
    expect(orchestrator.results()[0]).toMatchObject({ status: 'failed', error: 'boom' });
  });

  it('is called for a non-retryable failure but not for a retry', async () => {
    const failures: unknown[] = [];
    const worker = { onFailure: (error: unknown) => void failures.push(error) };
    const fatal = new NonRetryableError('fatal');
    await runOne(
      defineTask({
        name: 'work',
        handler: () => {
          throw fatal;
        },
      }),
      { worker },
    );
    expect(failures).toEqual([fatal]);

    failures.length = 0;
    await runOne(
      defineTask({
        name: 'work',
        handler: () => {
          throw new RetryError('later', { afterMs: 60_000 });
        },
      }),
      { worker, task: { maxAttempts: 3 } },
    );
    expect(failures).toEqual([]);
  });

  it('is called for an invalid input and an output that cannot be encoded', async () => {
    const failures: string[] = [];
    const worker = { onFailure: (error: unknown) => void failures.push((error as Error).message) };
    await runOne(
      defineTask({ name: 'work', input: z.object({ id: z.string() }), handler: () => 1 }),
      { worker, task: { input: { id: 7 } } },
    );
    await runOne(defineTask({ name: 'work', handler: () => 10n }), { worker });
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/^task work: invalid input: 1 issue: /);
    expect(failures[1]).toMatch(/^encode output: /);
  });

  it('is called for an output the orchestrator cannot store', async () => {
    const failures: string[] = [];
    await runOne(defineTask({ name: 'work', handler: () => 'x'.repeat(500) }), {
      worker: { onFailure: (error) => void failures.push((error as Error).message) },
      orchestrator: { maxInlineBytes: 200 },
    });
    expect(failures).toEqual([expect.stringMatching(/^output of 502 bytes exceeds /)]);
  });

  it('logs a hook that throws or rejects and still sends the result', async () => {
    for (const onFailure of [
      () => {
        throw new Error('sentry is down');
      },
      () => Promise.reject(new Error('sentry is down')),
    ]) {
      const { orchestrator, records } = await runOne(
        defineTask({
          name: 'work',
          handler: () => {
            throw new Error('boom');
          },
        }),
        { worker: { onFailure } },
      );
      expect(orchestrator.results()[0]).toMatchObject({ status: 'failed', error: 'boom' });
      const logged = records.find((r) => r.msg === 'failure hook threw');
      expect(logged).toMatchObject({ level: 'error', fields: { task_name: 'work', attempt: 1 } });
      expect((logged?.fields['error'] as Error).message).toBe('sentry is down');
    }
  });
});

describe('interceptors', () => {
  it('wrap the handler with the first outermost and see validation errors', async () => {
    const events: string[] = [];
    const interceptor =
      (name: string): Interceptor =>
      async (ctx, next) => {
        events.push(`${name} before ${ctx.task.name}`);
        try {
          return await next(ctx);
        } finally {
          events.push(`${name} after`);
        }
      };
    const task = defineTask({
      name: 'work',
      input: z.object({ id: z.string() }),
      handler: (input) => {
        events.push('handler');
        return input.id;
      },
    });
    const { orchestrator } = await runOne(task, {
      worker: { interceptors: [interceptor('outer'), interceptor('inner')] },
      task: { input: { id: 'a' } },
    });
    expect(events).toEqual([
      'outer before work',
      'inner before work',
      'handler',
      'inner after',
      'outer after',
    ]);
    expect(orchestrator.results()[0]).toMatchObject({ status: 'succeeded', output: 'a' });

    events.length = 0;
    const bad = await runOne(task, {
      worker: { interceptors: [interceptor('outer')] },
      task: { input: { id: 7 } },
    });
    expect(events).toEqual(['outer before work', 'outer after']); // validation ran inside
    expect(bad.orchestrator.results()[0]).toMatchObject({ status: 'failed', retryable: false });
  });

  it('can replace the context and the result, and an error they throw is the task error', async () => {
    const task = defineTask({
      name: 'work',
      handler: (_input, ctx) => ctx.logger.constructor === Object && ctx.task.attempt,
    });
    const replace: Interceptor = async (ctx, next) => ({
      wrapped: await next({ ...ctx, task: { ...ctx.task, attempt: 99 } }),
    });
    const { orchestrator } = await runOne(task, { worker: { interceptors: [replace] } });
    expect(orchestrator.results()[0]).toMatchObject({
      status: 'succeeded',
      output: { wrapped: 99 },
    });

    const throwing: Interceptor = () => {
      throw new NonRetryableError('interceptor refused');
    };
    const refused = await runOne(task, { worker: { interceptors: [throwing] } });
    expect(refused.orchestrator.results()[0]).toMatchObject({
      status: 'failed',
      retryable: false,
      error: 'interceptor refused',
    });
  });
});
