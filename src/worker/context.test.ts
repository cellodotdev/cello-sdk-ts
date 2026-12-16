import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeadlineExceededError,
  SessionLostError,
  type Task,
  TaskStoppedError,
  currentTask,
  defineTask,
} from '../index.js';
import { FakeOrchestrator, type FakeOrchestratorOptions } from '../testing/orchestrator.js';
import {
  advance,
  captureLogger,
  countRequests,
  startWorker,
  until,
  useFakeClock,
} from './session.fixture.js';

/** Lets handlers that wait for their signal return, so that a worker can shut down before the drain timeout exists. */
let finish: AbortController;

beforeEach(() => {
  useFakeClock();
  finish = new AbortController();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A handler that waits for its signal and records the cause. */
function waiting(causes: unknown[], tasks: Task[] = []) {
  return defineTask({
    name: 'wait',
    handler: (_input, ctx) => {
      tasks.push(ctx.task);
      return new Promise<null>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          causes.push(ctx.signal.reason);
          resolve(null);
        });
        finish.signal.addEventListener('abort', () => resolve(null));
      });
    },
  });
}

const releases = (records: { msg: string; fields: Record<string, unknown> }[]) =>
  records.filter((r) => r.msg === 'task released').map((r) => r.fields['reason']);

describe('task deadline', () => {
  it('aborts the handler at the deadline, reports nothing and holds the slot until the stop list names the task', async () => {
    // Heartbeats are far apart, so only the deadline acts for a minute.
    const orchestrator = new FakeOrchestrator({ heartbeatIntervalSeconds: 60 });
    orchestrator.enqueue({ name: 'wait', deadline: new Date(Date.now() + 2_000) });
    orchestrator.enqueue({ name: 'wait' });
    const causes: unknown[] = [];
    const tasks: Task[] = [];
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) =>
      w.register(waiting(causes, tasks)),
    );

    await until(() => tasks.length === 1);
    await advance(1_800);
    expect(causes).toEqual([]);
    await advance(400);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toBeInstanceOf(DeadlineExceededError);
    expect((causes[0] as Error).message).toBe('worker: task deadline exceeded');

    // The slot is still held: no second task starts, no result is sent, nothing is released yet.
    await advance(30_000);
    expect(tasks).toHaveLength(1);
    expect(orchestrator.results()).toEqual([]);
    expect(releases(records)).toEqual([]);

    // The heartbeat after the orchestrator timed the delivery out names it in the stop list.
    await until(() => releases(records).length === 1);
    expect(releases(records)).toEqual(['deadline']);
    await until(() => tasks.length === 2);
    expect(orchestrator.results()).toEqual([]);
    finish.abort();
    await started.stop();
  });

  it('releases a deadline task at once when the orchestrator has no stop list', async () => {
    const orchestrator = new FakeOrchestrator({ features: [], heartbeatIntervalSeconds: 60 });
    orchestrator.enqueue({ name: 'wait', deadline: new Date(Date.now() + 2_000) });
    const causes: unknown[] = [];
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(waiting(causes)));

    await until(() => releases(records).length === 1);
    expect(releases(records)).toEqual(['deadline']);
    expect(orchestrator.results()).toEqual([]);
    finish.abort();
    await started.stop();
  });

  it('does not report a result the handler produced after the deadline', async () => {
    const orchestrator = new FakeOrchestrator({ features: [] });
    orchestrator.enqueue({ name: 'late', deadline: new Date(Date.now() + 1_000) });
    const late = defineTask({
      name: 'late',
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return 'too late';
      },
    });
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(late));

    await advance(10_000);
    expect(orchestrator.results()).toEqual([]);
    expect(releases(records)).toEqual(['deadline']);
    finish.abort();
    await started.stop();
  });

  it('ends the old delivery when the same task is assigned again', async () => {
    const orchestrator = new FakeOrchestrator({ heartbeatIntervalSeconds: 600 });
    orchestrator.enqueue({ name: 'wait', maxAttempts: 3, deadline: new Date(Date.now() + 2_000) });
    const causes: unknown[] = [];
    const tasks: Task[] = [];
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger, capacity: 2 }, (w) =>
      w.register(waiting(causes, tasks)),
    );

    // The deadline passes, the orchestrator queues the task again and hands it to the free slot.
    await until(() => tasks.length === 2);
    expect(tasks.map((t) => t.attempt)).toEqual([1, 2]);
    await until(() => releases(records).length === 1);
    expect(releases(records)).toEqual(['deadline']);
    expect(records.find((r) => r.msg === 'task released')?.fields['attempt']).toBe(1);
    expect(causes[0]).toBeInstanceOf(DeadlineExceededError);

    // No slot leaked: two further tasks of another name run at the same time.
    const running: string[] = [];
    const parked = defineTask({
      name: 'parked',
      handler: (_input, ctx) => {
        running.push(ctx.task.id);
        return new Promise<null>(() => undefined);
      },
    });
    const second = startWorker(orchestrator, { logger, capacity: 2 }, (w) => w.register(parked));
    orchestrator.enqueue({ name: 'parked' });
    orchestrator.enqueue({ name: 'parked' });
    await until(() => running.length === 2);
    second.controller.abort();
    finish.abort();
    await started.stop().catch(() => undefined);
  });
});

describe('cancellation causes', () => {
  async function runWaiting(options: FakeOrchestratorOptions = {}) {
    const orchestrator = new FakeOrchestrator(options);
    const id = orchestrator.enqueue({ name: 'wait' });
    const causes: unknown[] = [];
    const tasks: Task[] = [];
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) =>
      w.register(waiting(causes, tasks)),
    );
    await until(() => tasks.length === 1);
    return { orchestrator, id, causes, records, started };
  }

  it('aborts with TaskStoppedError when the orchestrator stops the task, and sends no result', async () => {
    const { orchestrator, id, causes, records, started } = await runWaiting();
    orchestrator.stop(id);
    await until(() => causes.length === 1);
    expect(causes[0]).toBeInstanceOf(TaskStoppedError);
    expect(releases(records)).toEqual(['stopped']);
    await advance(2_000);
    expect(orchestrator.results()).toEqual([]);
    finish.abort();
    await started.stop();
  });

  it('aborts with SessionLostError when the orchestrator forgot the worker', async () => {
    const { orchestrator, causes, records, started } = await runWaiting();
    orchestrator.forgetWorkers();
    await until(() => causes.length === 1);
    expect(causes[0]).toBeInstanceOf(SessionLostError);
    expect(releases(records)).toEqual(['session_lost']);
    expect(orchestrator.results()).toEqual([]);
    finish.abort();
    await started.stop();
  });
});

describe('task context', () => {
  it('gives the handler the task metadata and a logger that identifies the task', async () => {
    const orchestrator = new FakeOrchestrator();
    const deadline = new Date(Date.now() + 60_000);
    const id = orchestrator.enqueue({
      name: 'meta',
      input: { a: 1 },
      attempt: 2,
      maxAttempts: 4,
      deadline,
      runId: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stageIndex: 2,
      batchIndex: 1,
      batchCount: 5,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=value',
    });
    let seen: Task | undefined;
    const { logger, records } = captureLogger();
    const meta = defineTask({
      name: 'meta',
      handler: (_input, ctx) => {
        seen = ctx.task;
        ctx.logger.info('hello from the handler');
        return null;
      },
    });
    const started = startWorker(orchestrator, { logger }, (w) => w.register(meta));

    await until(() => orchestrator.results().length === 1);
    expect(seen).toMatchObject({
      id,
      name: 'meta',
      input: { a: 1 },
      attempt: 2,
      maxAttempts: 4,
      runId: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stage: 'meta',
      stageIndex: 2,
      batchIndex: 1,
      batchCount: 5,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=value',
    });
    expect(seen?.deadline).toBeInstanceOf(Date);
    expect(seen?.deadline?.getTime()).toBe(deadline.getTime());
    expect(seen?.workerId).toBe(orchestrator.registrations()[0]?.workerId);
    expect(records.find((r) => r.msg === 'hello from the handler')?.fields).toMatchObject({
      worker_id: seen?.workerId,
      task_id: id,
      task_name: 'meta',
      attempt: 2,
      run_id: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stage: 'meta',
    });
    finish.abort();
    await started.stop();
  });

  it('leaves out the origin fields of a task queued directly', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'meta' });
    let seen: Task | undefined;
    const meta = defineTask({
      name: 'meta',
      handler: (_input, ctx) => {
        seen = ctx.task;
        return null;
      },
    });
    const started = startWorker(orchestrator, {}, (w) => w.register(meta));
    await until(() => orchestrator.results().length === 1);
    expect(seen).not.toHaveProperty('runId');
    expect(seen).not.toHaveProperty('stageIndex');
    expect(seen).not.toHaveProperty('deadline');
    expect(countRequests(orchestrator, 'POST', '/poll')).toBeGreaterThan(0);
    finish.abort();
    await started.stop();
  });
});

describe('currentTask', () => {
  /** Code below the handler: it is not passed `ctx`. */
  const idBelow = () => currentTask()?.task.id;

  it('is undefined outside a handler', () => {
    expect(currentTask()).toBeUndefined();
  });

  it('returns the context of the handler from code that is not passed ctx, after an await', async () => {
    const orchestrator = new FakeOrchestrator();
    const taskId = orchestrator.enqueue({ name: 'deep' });
    let seen: unknown;
    let contextSeen: unknown;
    const deep = defineTask({
      name: 'deep',
      handler: async (_input, ctx) => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 10));
        seen = idBelow();
        contextSeen = currentTask();
        expect(contextSeen).toBe(ctx);
        return null;
      },
    });
    const started = startWorker(orchestrator, {}, (w) => w.register(deep));
    await until(() => orchestrator.results().length === 1);
    expect(seen).toBe(taskId);
    expect(orchestrator.results()[0]?.status).toBe('succeeded');
    await started.stop();
  });

  it('gives each of two tasks that run at once its own context', async () => {
    const orchestrator = new FakeOrchestrator();
    const first = orchestrator.enqueue({ name: 'pair' });
    const second = orchestrator.enqueue({ name: 'pair' });
    const seen = new Map<string, string | undefined>();
    const gate = Promise.withResolvers<void>();
    let running = 0;
    const pair = defineTask({
      name: 'pair',
      handler: async (_input, ctx) => {
        running++;
        await gate.promise; // both handlers are in flight before either looks
        seen.set(ctx.task.id, idBelow());
        return null;
      },
    });
    const started = startWorker(orchestrator, { capacity: 2 }, (w) => w.register(pair));
    await until(() => running === 2);
    gate.resolve();
    await until(() => orchestrator.results().length === 2);
    expect(seen.get(first)).toBe(first);
    expect(seen.get(second)).toBe(second);
    await started.stop();
  });

  it('passes the replacement an interceptor hands on to the handler and the original to itself', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'swap' });
    let inInterceptor: unknown;
    let inHandler: unknown;
    let originalCtx: unknown;
    const swap = defineTask({
      name: 'swap',
      handler: () => {
        inHandler = currentTask();
        return null;
      },
    });
    const started = startWorker(
      orchestrator,
      {
        interceptors: [
          async (ctx, next) => {
            originalCtx = ctx;
            inInterceptor = currentTask();
            return next({ ...ctx });
          },
        ],
      },
      (w) => w.register(swap),
    );
    await until(() => orchestrator.results().length === 1);
    expect(inInterceptor).toBe(originalCtx);
    expect(inHandler).not.toBe(originalCtx);
    expect(inHandler).toEqual(originalCtx);
    await started.stop();
  });
});
