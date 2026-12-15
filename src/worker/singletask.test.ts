import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NonRetryableError,
  RetryError,
  SessionLostError,
  ShutdownError,
  TaskFailedError,
  Worker,
  defineTask,
  runWorker,
  silentLogger,
} from '../index.js';
import { sleep } from '../clock.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import { advance, captureLogger, startWorker, until, useFakeClock } from './session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const paths = (orchestrator: FakeOrchestrator) =>
  orchestrator.requests().map((r) => `${r.method} ${r.path.replace(/^\/v1\/workers\/[^/]+/, '')}`);

const ok = defineTask({ name: 'job', handler: () => 'done' });

describe('single-task lifecycle', () => {
  it('registers as single-task, handles one task and ends without polling again or deregistering', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'job' });
    orchestrator.enqueue({ name: 'job' });
    const started = startWorker(orchestrator, { lifecycle: 'single-task' }, (w) => w.register(ok));

    await until(() => orchestrator.results().length === 1);
    await started.done; // resolves for a succeeded task
    const polls = paths(orchestrator).filter((p) => p === 'POST /poll').length;
    await advance(60_000);

    expect(orchestrator.registrations()[0]).toMatchObject({
      lifecycle: 'single-task',
      capacity: 1,
    });
    expect(orchestrator.results()).toHaveLength(1);
    expect(paths(orchestrator).filter((p) => p === 'POST /poll')).toHaveLength(polls);
    expect(paths(orchestrator)).not.toContain('DELETE ');
  });

  it.each([
    ['a task that fails', () => new Error('boom'), 'worker: task failed: boom', true],
    [
      'a task that asks for a retry',
      () => new RetryError('later'),
      'worker: task failed: later',
      true,
    ],
    [
      'a task that fails without retry',
      () => new NonRetryableError('fatal'),
      'worker: task failed: fatal',
      false,
    ],
  ])('rejects with a TaskFailedError for %s', async (_name, error, message, retryable) => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'job' });
    const job = defineTask({
      name: 'job',
      handler: () => {
        throw error();
      },
    });
    const started = startWorker(orchestrator, { lifecycle: 'single-task' }, (w) => w.register(job));
    const outcome = started.done.catch((e: unknown) => e);
    await until(() => orchestrator.results().length === 1);
    const rejection = await outcome;
    expect(rejection).toBeInstanceOf(TaskFailedError);
    expect(rejection).toMatchObject({ message, retryable });
  });

  it('rejects with SessionLostError when the orchestrator forgot the worker', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'job' });
    const release = new AbortController();
    const waiting = defineTask({
      name: 'job',
      handler: (_input, ctx) =>
        new Promise<null>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(null));
          release.signal.addEventListener('abort', () => resolve(null));
        }),
    });
    const started = startWorker(orchestrator, { lifecycle: 'single-task' }, (w) =>
      w.register(waiting),
    );
    const outcome = started.done.catch((e: unknown) => e);
    await until(() => orchestrator.registrations().length === 1);
    await advance(100);

    orchestrator.forgetWorkers();
    await until(() => false, { maxMs: 3_000 }).catch(() => undefined);
    expect(await outcome).toBeInstanceOf(SessionLostError);
    expect(orchestrator.registrations()).toHaveLength(1); // a single-task worker does not register again
  });

  it('rejects with ShutdownError when it is shut down before its task is reported', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'job' });
    let begun = false;
    const waiting = defineTask({
      name: 'job',
      handler: (_input, ctx) => {
        begun = true;
        return new Promise<null>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(null));
        });
      },
    });
    const started = startWorker(
      orchestrator,
      { lifecycle: 'single-task', drainTimeoutMs: 1_000 },
      (w) => w.register(waiting),
    );
    const outcome = started.done.catch((e: unknown) => e);
    await until(() => begun);
    started.controller.abort();
    await until(() => false, { maxMs: 5_000 }).catch(() => undefined);

    const error = await outcome;
    expect(error).toBeInstanceOf(ShutdownError);
    expect((error as Error).message).toBe(
      'worker: single-task worker shut down before its task was reported',
    );
    expect(orchestrator.results()).toEqual([]);
  });

  it('rejects with ShutdownError when it is shut down before it registered', async () => {
    const orchestrator = new FakeOrchestrator();
    const worker = new Worker({
      baseUrl: orchestrator.url,
      fetch: orchestrator.fetch,
      logger: silentLogger,
      lifecycle: 'single-task',
    }).register(ok);
    await expect(worker.run(AbortSignal.abort())).rejects.toBeInstanceOf(ShutdownError);
  });

  it('is not mistaken for a lost session by a heartbeat that races the accepted result', async () => {
    // The orchestrator removes a single-task worker when it takes the result, so a heartbeat sent
    // at the same moment answers 404. Run the race at several offsets.
    for (const handlerMs of [990, 995, 999, 1_000, 1_001, 1_005, 1_010]) {
      const orchestrator = new FakeOrchestrator();
      orchestrator.enqueue({ name: 'job' });
      const job = defineTask({
        name: 'job',
        handler: async () => {
          await sleep(handlerMs);
          return 'done';
        },
      });
      const started = startWorker(orchestrator, { lifecycle: 'single-task' }, (w) =>
        w.register(job),
      );
      const outcome = started.done.then(
        () => 'resolved',
        (e: unknown) => e,
      );
      await until(() => orchestrator.results().length === 1);
      await advance(5_000);
      expect(await outcome).toBe('resolved');
    }
  });
});

describe('single-task options', () => {
  const options = { baseUrl: 'http://orchestrator.test' };

  it('needs capacity 1', () => {
    expect(() => new Worker({ ...options, lifecycle: 'single-task', capacity: 2 })).toThrow(
      'worker: single-task lifecycle requires capacity 1',
    );
  });

  it('rejects a concurrency', () => {
    const worker = new Worker({ ...options, lifecycle: 'single-task' });
    expect(() => worker.register(ok, { concurrency: 2 })).toThrow(
      'worker: register "job": concurrency does not apply to the single-task lifecycle, which has capacity 1',
    );
  });

  it('rejects an unknown lifecycle', () => {
    expect(() => new Worker({ ...options, lifecycle: 'forever' as 'single-task' })).toThrow(
      'worker: unknown lifecycle "forever" (want "long-running" or "single-task")',
    );
  });
});

describe('runWorker exit status', () => {
  async function exitStatus(handler: () => unknown, extra: { capacity?: number } = {}) {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'job' });
    const { logger, records } = captureLogger();
    const job = defineTask({ name: 'job', handler });
    let code: number | undefined;
    void runWorker(
      {
        baseUrl: orchestrator.url,
        fetch: orchestrator.fetch,
        logger,
        lifecycle: 'single-task',
        ...extra,
      },
      (w) => w.register(job),
    ).then((c) => {
      code = c;
    });
    await until(() => code !== undefined);
    return { code, records };
  }

  it.each([
    ['a task that succeeds', () => 'done', 0],
    [
      'a task that fails',
      () => {
        throw new Error('boom');
      },
      1,
    ],
    [
      'a task that asks for a retry',
      () => {
        throw new RetryError('later');
      },
      1,
    ],
    [
      'a task that fails without retry',
      () => {
        throw new NonRetryableError('fatal');
      },
      3,
    ],
  ])('returns the status for %s', async (_name, handler, want) => {
    const { code, records } = await exitStatus(handler);
    expect(code).toBe(want);
    expect(records.some((r) => r.msg === 'worker stopped')).toBe(want !== 0);
  });

  it('returns 2 for invalid options', async () => {
    const { code, records } = await exitStatus(() => 'done', { capacity: 2 });
    expect(code).toBe(2);
    expect(records[0]).toMatchObject({ level: 'error', msg: 'worker stopped' });
  });
});
