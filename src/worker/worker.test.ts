import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RejectedError, TaskStoppedError, Worker, defineTask, silentLogger } from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import {
  advance,
  captureLogger,
  countRequests,
  startWorker,
  until,
  useFakeClock,
} from './session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const greet = defineTask<{ name: string }, string>({
  name: 'greet',
  handler: (input) => `hello ${input.name}`,
});

describe('worker session', () => {
  it('registers, polls, runs the handler and reports the result', async () => {
    const orchestrator = new FakeOrchestrator();
    const id = orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const started = startWorker(orchestrator, { name: 'pod-1' }, (w) => w.register(greet));

    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]).toMatchObject({
      taskId: id,
      taskName: 'greet',
      status: 'succeeded',
      output: 'hello ada',
    });
    expect(orchestrator.registrations()).toEqual([
      {
        name: 'pod-1',
        tasks: ['greet'],
        capacity: 1,
        lifecycle: 'long-running',
        protocolVersions: ['1.0', '1.1'],
        workerId: '00000000-0000-4000-8000-000000000002', // the task took the first id
      },
    ]);

    await started.stop();
    expect(
      countRequests(orchestrator, 'DELETE', '/v1/workers/00000000-0000-4000-8000-000000000002'),
    ).toBe(1);
    expect(orchestrator.workers()).toEqual([]);
  });

  it('registers again after the orchestrator forgot the worker', async () => {
    const orchestrator = new FakeOrchestrator();
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(greet));
    await until(() => orchestrator.registrations().length === 1);

    orchestrator.forgetWorkers();
    await until(() => orchestrator.registrations().length === 2);
    expect(records.some((r) => r.msg === 'session lost; registering again')).toBe(true);

    orchestrator.enqueue({ name: 'greet', input: { name: 'grace' } });
    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]?.workerId).toBe(orchestrator.registrations()[1]?.workerId);
    await started.stop();
  });

  it('does not poll again while the capacity is used', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'slow' });
    orchestrator.enqueue({ name: 'slow' });
    const release: (() => void)[] = [];
    const slow = defineTask({
      name: 'slow',
      handler: () => new Promise<null>((resolve) => release.push(() => resolve(null))),
    });
    const started = startWorker(orchestrator, { capacity: 1 }, (w) => w.register(slow));

    await until(() => release.length === 1);
    await advance(10_000);
    expect(release).toHaveLength(1);
    expect(countRequests(orchestrator, 'POST', '/poll')).toBe(1);

    release[0]?.();
    await until(() => release.length === 2);
    release[1]?.();
    await until(() => orchestrator.results().length === 2);
    await started.stop();
  });

  it('retries a failing registration after 1 s, then 2 s', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/v1/workers', 2, 500);
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    const attempts = () => countRequests(orchestrator, 'POST', '/v1/workers');

    await advance(900);
    expect(attempts()).toBe(1);
    await advance(200);
    expect(attempts()).toBe(2);
    await advance(1_800);
    expect(attempts()).toBe(2);
    await advance(300);
    expect(attempts()).toBe(3);
    expect(orchestrator.registrations()).toHaveLength(1);
    await started.stop();
  });

  it('ends run when the registration is rejected', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/v1/workers', 1, 400);
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    const rejection = expect(started.done).rejects.toThrow(RejectedError);
    await advance(10);
    await rejection;
    await expect(started.done).rejects.toThrow(
      'worker: register: orchestrator returned 400 invalid_request: invalid request',
    );
  });

  it('retries a result the orchestrator could not take', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/result', 2, 500);
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));

    await until(() => orchestrator.results().length === 1);
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(3);
    await started.stop();
  });

  it('drops a result the orchestrator refuses as a conflict without retrying', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/result', 1, 409);
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(greet));

    await until(() => records.some((r) => r.msg === 'task released'));
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(1);
    expect(orchestrator.results()).toEqual([]);
    expect(records.find((r) => r.msg === 'task released')?.fields).toMatchObject({
      reason: 'result_conflict',
      task_name: 'greet',
    });
    await started.stop();
  });

  it('aborts the handler and sends no result when the stop list names the task', async () => {
    const orchestrator = new FakeOrchestrator();
    const id = orchestrator.enqueue({ name: 'wait' });
    let cause: unknown;
    let begun = false;
    const wait = defineTask({
      name: 'wait',
      handler: (_input, ctx) => {
        begun = true;
        return new Promise<null>((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            cause = ctx.signal.reason;
            resolve(null);
          });
        });
      },
    });
    const started = startWorker(orchestrator, {}, (w) => w.register(wait));

    await until(() => begun);
    orchestrator.stop(id);
    await until(() => cause !== undefined);
    expect(cause).toBeInstanceOf(TaskStoppedError);
    await advance(1_000);
    expect(orchestrator.results()).toEqual([]);
    await started.stop();
  });

  it('fetches an input stored by reference', async () => {
    const orchestrator = new FakeOrchestrator({ maxPayloadBytes: 10_000 });
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' }, inputByReference: true });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));

    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]?.output).toBe('hello ada');
    expect(countRequests(orchestrator, 'GET', '/input')).toBe(1);
    await started.stop();
  });

  it('uploads an output too large for the result body and reports it by reference', async () => {
    const orchestrator = new FakeOrchestrator({ maxInlineBytes: 200, maxPayloadBytes: 10_000 });
    const id = orchestrator.enqueue({ name: 'big' });
    const big = defineTask({ name: 'big', handler: () => 'x'.repeat(500) });
    const started = startWorker(orchestrator, {}, (w) => w.register(big));

    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]).toMatchObject({
      status: 'succeeded',
      outputRef: `tasks/${id}/output`,
      output: 'x'.repeat(500),
    });
    await started.stop();
  });

  it('fails a task whose output cannot be stored non-retryably', async () => {
    const orchestrator = new FakeOrchestrator({ maxInlineBytes: 200 });
    orchestrator.enqueue({ name: 'big' });
    const big = defineTask({ name: 'big', handler: () => 'x'.repeat(500) });
    const started = startWorker(orchestrator, {}, (w) => w.register(big));

    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]).toMatchObject({ status: 'failed', retryable: false });
    expect(orchestrator.results()[0]?.error).toMatch(/^output of 502 bytes exceeds /);
    await started.stop();
  });

  it('works with an orchestrator that speaks only protocol 1.0', async () => {
    const orchestrator = new FakeOrchestrator({ protocolVersion: '1.0' });
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));

    await until(() => orchestrator.results().length === 1);
    await advance(3_000); // heartbeats answer 204
    expect(countRequests(orchestrator, 'POST', '/heartbeat')).toBeGreaterThan(0);
    expect(orchestrator.results()).toHaveLength(1);
    await started.stop();
  });

  it('reports an unknown error as a retryable failure', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'boom' });
    const boom = defineTask({
      name: 'boom',
      handler: () => {
        throw new Error('boom');
      },
    });
    const started = startWorker(orchestrator, {}, (w) => w.register(boom));

    await until(() => orchestrator.results().length === 1);
    expect(orchestrator.results()[0]).toMatchObject({
      status: 'failed',
      error: 'boom',
      retryable: true,
    });
    await started.stop();
  });
});

describe('Worker.register', () => {
  const noop = defineTask({ name: 'ok', handler: () => null });

  it.each([
    ['', /task name must match/],
    ['Upper', /task name must match/],
    ['-lead', /task name must match/],
    ['a'.repeat(64), /task name must match .* at most 63 characters/],
  ])('rejects the name %j', (name, message) => {
    const orchestrator = new FakeOrchestrator();
    expect(() =>
      newWorker(orchestrator).register(defineTask({ name, handler: () => null })),
    ).toThrow(message);
  });

  it('rejects a duplicate and a registration after run', async () => {
    const orchestrator = new FakeOrchestrator();
    const worker = newWorker(orchestrator);
    worker.register(noop);
    expect(() => worker.register(noop)).toThrow(
      'worker: register "ok": a handler is already registered for this task name',
    );
    const controller = new AbortController();
    const done = worker.run(controller.signal);
    expect(() => worker.register(defineTask({ name: 'late', handler: () => null }))).toThrow(
      'worker: register called after run',
    );
    await expect(worker.run()).rejects.toThrow('worker: run called twice');
    controller.abort();
    await advance(10);
    await done;
  });

  it('rejects run without tasks', async () => {
    const orchestrator = new FakeOrchestrator();
    await expect(newWorker(orchestrator).run()).rejects.toThrow('worker: no tasks registered');
  });
});

describe('Retry-After on 503', () => {
  const pollRequests = (o: FakeOrchestrator) => countRequests(o, 'POST', '/poll');

  it('waits the Retry-After of a poll before polling again and keeps the session', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/poll', 1, 503, { retryAfterSeconds: 5 });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    await advance(4_900);
    expect(pollRequests(orchestrator)).toBe(1);
    await advance(200);
    expect(pollRequests(orchestrator)).toBe(2);
    expect(orchestrator.registrations()).toHaveLength(1);
    await started.stop();
  });

  it('polls again after 1 s when a shutting_down answer carries no Retry-After', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/poll', 1, 503, { retryAfterSeconds: null });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    await advance(900);
    expect(pollRequests(orchestrator)).toBe(1);
    await advance(200);
    expect(pollRequests(orchestrator)).toBe(2);
    await started.stop();
  });

  it('repeats a result after Retry-After without counting the tries', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/result', 6, 503, { retryAfterSeconds: 3 });
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    await advance(100);
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(1);
    await advance(2_900);
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(2);
    await advance(15_000);
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(7);
    expect(orchestrator.results()).toHaveLength(1);
    await started.stop();
  });

  it('registers again after the Retry-After, not after 1 s', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/v1/workers', 1, 503, { retryAfterSeconds: 5 });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    const attempts = () => countRequests(orchestrator, 'POST', '/v1/workers');
    await advance(4_900);
    expect(attempts()).toBe(1);
    await advance(200);
    expect(attempts()).toBe(2);
    expect(orchestrator.registrations()).toHaveLength(1);
    await started.stop();
  });

  it('drops a result after five tries when the 503 carries no Retry-After', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/result', 5, 503, { retryAfterSeconds: null });
    orchestrator.enqueue({ name: 'greet', input: { name: 'ada' } });
    const started = startWorker(orchestrator, {}, (w) => w.register(greet));
    await advance(20_000);
    expect(countRequests(orchestrator, 'POST', '/result')).toBe(5);
    expect(orchestrator.results()).toHaveLength(0);
    await started.stop();
  });
});

function newWorker(orchestrator: FakeOrchestrator): Worker {
  return new Worker({ baseUrl: orchestrator.url, fetch: orchestrator.fetch, logger: silentLogger });
}
