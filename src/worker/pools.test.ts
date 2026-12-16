import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker, defineTask } from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import { startWorker, until, useFakeClock } from './session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const noop = (name: string) => defineTask({ name, handler: () => null });

describe('worker capacity', () => {
  it('registers the capacity option', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { capacity: 3 }, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(orchestrator.registrations()[0]?.capacity).toBe(3);
    await started.stop();
  });

  it('defaults to 1', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, {}, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(orchestrator.registrations()[0]?.capacity).toBe(1);
    await started.stop();
  });

  it('lets CELLO_WORKER_CAPACITY win over the option', async () => {
    vi.stubEnv('CELLO_WORKER_CAPACITY', '8');
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { capacity: 2 }, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(orchestrator.registrations()[0]?.capacity).toBe(8);
    await started.stop();
  });

  it('ignores an empty CELLO_WORKER_CAPACITY', async () => {
    vi.stubEnv('CELLO_WORKER_CAPACITY', '');
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { capacity: 2 }, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(orchestrator.registrations()[0]?.capacity).toBe(2);
    await started.stop();
  });

  it.each([
    ['0', undefined, 'worker: CELLO_WORKER_CAPACITY="0" is not an integer from 1 to 1024'],
    ['1025', undefined, 'worker: CELLO_WORKER_CAPACITY="1025" is not an integer from 1 to 1024'],
    ['8.5', undefined, 'worker: CELLO_WORKER_CAPACITY="8.5" is not an integer from 1 to 1024'],
    ['x', 4, 'worker: CELLO_WORKER_CAPACITY="x" is not an integer from 1 to 1024'],
    ['', 0, 'worker: capacity 0 is not an integer from 1 to 1024'],
    ['', -1, 'worker: capacity -1 is not an integer from 1 to 1024'],
    ['', 1025, 'worker: capacity 1025 is not an integer from 1 to 1024'],
    ['', 2.5, 'worker: capacity 2.5 is not an integer from 1 to 1024'],
  ])('rejects CELLO_WORKER_CAPACITY=%j with capacity %j', (env, capacity, message) => {
    vi.stubEnv('CELLO_WORKER_CAPACITY', env);
    expect(() => new Worker({ baseUrl: 'http://orchestrator.test', capacity })).toThrow(message);
  });
});

describe('concurrency per task', () => {
  it('registers a task with a concurrency separately, and the others together', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { capacity: 5 }, (w) =>
      w.register(noop('fetch')).register(noop('score'), { concurrency: 4 }).register(noop('store')),
    );
    await until(() => orchestrator.registrations().length === 2);
    expect(
      orchestrator
        .registrations()
        .map((r) => ({ tasks: r.tasks, capacity: r.capacity }))
        .sort((a, b) => a.capacity - b.capacity),
    ).toEqual([
      { tasks: ['score'], capacity: 4 },
      { tasks: ['fetch', 'store'], capacity: 5 },
    ]);
    await started.stop();
  });

  it('never runs more tasks of a name than its concurrency', async () => {
    const orchestrator = new FakeOrchestrator();
    for (let i = 0; i < 6; i++) orchestrator.enqueue({ name: 'score' });
    const release: (() => void)[] = [];
    let running = 0;
    let peak = 0;
    const score = defineTask({
      name: 'score',
      handler: async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => release.push(resolve));
        running--;
        return null;
      },
    });
    const started = startWorker(orchestrator, { capacity: 1 }, (w) =>
      w.register(score, { concurrency: 4 }),
    );

    await until(() => running === 4);
    // Time passes and the orchestrator has two more tasks, but the fifth must wait.
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1_000);
    expect(running).toBe(4);
    expect(orchestrator.registrations()).toMatchObject([{ tasks: ['score'], capacity: 4 }]);

    release.shift()?.();
    await until(() => release.length === 4 && running === 4);
    expect(peak).toBe(4);

    while (orchestrator.results().length < 6) {
      release.shift()?.();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(peak).toBe(4);
    await started.stop();
  });

  it('serves each pool independently', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'a' });
    orchestrator.enqueue({ name: 'b' });
    const started = startWorker(orchestrator, {}, (w) =>
      w.register(noop('a'), { concurrency: 1 }).register(noop('b')),
    );
    await until(() => orchestrator.results().length === 2);
    expect(new Set(orchestrator.results().map((r) => r.workerId)).size).toBe(2);
    await started.stop();
    expect(orchestrator.workers()).toEqual([]);
  });

  it.each([0, 1025, 2.5, -1])('rejects concurrency %j', (concurrency) => {
    const worker = new Worker({ baseUrl: 'http://orchestrator.test' });
    expect(() => worker.register(noop('a'), { concurrency })).toThrow(
      `worker: register "a": concurrency ${concurrency} is not an integer from 1 to 1024`,
    );
  });

  it('rejects run when more than 64 task names share a registration', async () => {
    const orchestrator = new FakeOrchestrator();
    const worker = new Worker({ baseUrl: orchestrator.url, fetch: orchestrator.fetch });
    for (let i = 0; i < 65; i++) worker.register(noop(`task-${i}`));
    await expect(worker.run()).rejects.toThrow(
      'worker: 65 task names share one registration, at most 64 fit; give some of them a concurrency',
    );
    expect(orchestrator.requests()).toEqual([]);
  });

  it('accepts 64 shared names plus tasks with a concurrency', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, {}, (w) => {
      for (let i = 0; i < 64; i++) w.register(noop(`task-${i}`));
      w.register(noop('extra'), { concurrency: 2 });
    });
    await until(() => orchestrator.registrations().length === 2);
    await started.stop();
  });
});

function registrationBody(orchestrator: FakeOrchestrator): Record<string, unknown> {
  const request = orchestrator.requests().find((r) => r.path === '/v1/workers');
  if (request === undefined) throw new Error('no registration request');
  return JSON.parse(request.body) as Record<string, unknown>;
}

describe('managed worker queue scope', () => {
  it('registers the scope from CELLO_WORKER_NAMESPACE and CELLO_WORKER_PIPELINE', async () => {
    vi.stubEnv('CELLO_WORKER_NAMESPACE', 'cello-dev');
    vi.stubEnv('CELLO_WORKER_PIPELINE', 'hello');
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, {}, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(registrationBody(orchestrator)['scope']).toEqual({
      namespace: 'cello-dev',
      pipeline: 'hello',
    });
    await started.stop();
  });

  it('registers the scope option', async () => {
    const orchestrator = new FakeOrchestrator();
    const scope = { namespace: 'shop', pipeline: 'orders' };
    const started = startWorker(orchestrator, { scope }, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(registrationBody(orchestrator)['scope']).toEqual(scope);
    await started.stop();
  });

  it('sends no scope when neither variable is set', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, {}, (w) => w.register(noop('a')));
    await until(() => orchestrator.registrations().length === 1);
    expect(registrationBody(orchestrator)).not.toHaveProperty('scope');
    await started.stop();
  });

  it('rejects a namespace without a pipeline', () => {
    vi.stubEnv('CELLO_WORKER_NAMESPACE', 'cello-dev');
    expect(() => new Worker({ baseUrl: 'http://orchestrator.test' })).toThrow(
      'worker: CELLO_WORKER_NAMESPACE and CELLO_WORKER_PIPELINE must be set together',
    );
  });
});
