import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ShutdownError,
  TaskFailedError,
  Worker,
  defineTask,
  exitCode,
  runWorker,
  shutdownSignal,
  silentLogger,
} from '../index.js';
import { sleep } from '../clock.js';
import { FakeOrchestrator, type FakeOrchestratorOptions } from '../testing/orchestrator.js';
import { advance, captureLogger, startWorker, until, useFakeClock } from './session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const sequence = (orchestrator: FakeOrchestrator) =>
  orchestrator.requests().map((r) => `${r.method} ${r.path.replace(/^\/v1\/workers\/[^/]+/, '')}`);

describe('graceful shutdown', () => {
  it('stops polling as soon as the signal aborts', async () => {
    const orchestrator = new FakeOrchestrator({ pollTimeoutSeconds: 30 });
    const noop = defineTask({ name: 'noop', handler: () => null });
    const started = startWorker(orchestrator, {}, (w) => w.register(noop));
    await until(() => sequence(orchestrator).includes('POST /poll'));
    await advance(5_000);

    const polls = () => sequence(orchestrator).filter((r) => r === 'POST /poll').length;
    const before = polls();
    await started.stop();
    expect(polls()).toBe(before);
    await advance(60_000);
    expect(polls()).toBe(before);
    expect(sequence(orchestrator).at(-1)).toBe('DELETE ');
  });

  it('reports a handler that finishes within the drain timeout before it deregisters', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'slow' });
    let begun = false;
    const slow = defineTask({
      name: 'slow',
      handler: async (_input, ctx) => {
        begun = true;
        await sleep(3_000);
        return ctx.signal.aborted ? 'aborted' : 'finished';
      },
    });
    const started = startWorker(orchestrator, {}, (w) => w.register(slow));
    await until(() => begun);

    await started.stop();
    expect(orchestrator.results()[0]).toMatchObject({ status: 'succeeded', output: 'finished' });
    const calls = sequence(orchestrator);
    const result = calls.findIndex((c) => c.endsWith('/result'));
    expect(result).toBeGreaterThan(-1);
    expect(calls.indexOf('POST /drain')).toBeGreaterThan(-1);
    expect(calls.indexOf('POST /drain')).toBeLessThan(result);
    expect(calls.indexOf('DELETE ')).toBeGreaterThan(result);
    expect(calls.at(-1)).toBe('DELETE ');
  });

  it('aborts a handler that outlasts the drain timeout and still deregisters', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'stubborn' });
    const causes: unknown[] = [];
    let finishLate!: () => void;
    let begun = false;
    const stubborn = defineTask({
      name: 'stubborn',
      handler: (_input, ctx) => {
        begun = true;
        ctx.signal.addEventListener('abort', () => causes.push(ctx.signal.reason));
        // Ignores its signal: only the test lets it return.
        return new Promise<string>((resolve) => {
          finishLate = () => resolve('too late');
        });
      },
    });
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger, drainTimeoutMs: 5_000 }, (w) =>
      w.register(stubborn),
    );
    await until(() => begun);

    started.controller.abort();
    await advance(4_900);
    expect(causes).toEqual([]);
    expect(sequence(orchestrator)).not.toContain('DELETE ');
    await advance(200);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toBeInstanceOf(ShutdownError);
    expect((causes[0] as Error).message).toBe('worker: shutdown grace period elapsed');
    expect(sequence(orchestrator)).not.toContain('DELETE '); // the handler gets 2 s to return
    await advance(2_000);
    await started.done;

    expect(sequence(orchestrator).at(-1)).toBe('DELETE ');
    expect(records.map((r) => r.msg)).toEqual(
      expect.arrayContaining([
        'draining',
        'drain timeout; cancelling handlers',
        'handlers still running after cancellation',
        'deregistered',
      ]),
    );
    expect(records.find((r) => r.msg === 'drain timeout; cancelling handlers')?.fields).toEqual({
      worker_id: orchestrator.registrations()[0]?.workerId,
      timeout_ms: 5_000,
    });

    // An abandoned handler's late value is never reported.
    finishLate();
    await advance(5_000);
    expect(orchestrator.results()).toEqual([]);
    expect(records.find((r) => r.msg === 'task released')?.fields['reason']).toBe('shutdown');
  });

  it.each([
    [{}, 1],
    [{ features: [] }, 0],
  ] satisfies [FakeOrchestratorOptions, number][])(
    'sends the drain request only when the orchestrator offers it (%j)',
    async (options, drains) => {
      const orchestrator = new FakeOrchestrator(options);
      const noop = defineTask({ name: 'noop', handler: () => null });
      const started = startWorker(orchestrator, {}, (w) => w.register(noop));
      await until(() => orchestrator.registrations().length === 1);
      await started.stop();
      expect(sequence(orchestrator).filter((c) => c === 'POST /drain')).toHaveLength(drains);
      expect(orchestrator.workers()).toEqual([]);
    },
  );

  it('rejects a negative drain timeout', () => {
    const orchestrator = new FakeOrchestrator();
    expect(() => new Worker({ baseUrl: orchestrator.url, drainTimeoutMs: -1 })).toThrow(
      'worker: drainTimeoutMs must be 0 or more',
    );
  });
});

describe('onShutdown', () => {
  it('runs the cleanups once, in order, after the worker deregistered', async () => {
    const orchestrator = new FakeOrchestrator();
    const { logger, records } = captureLogger();
    const noop = defineTask({ name: 'noop', handler: () => null });
    const events: string[] = [];
    const started = startWorker(orchestrator, { logger }, (w) =>
      w
        .register(noop)
        .onShutdown(async () => {
          await sleep(100);
          events.push(`first after ${sequence(orchestrator).at(-1)}`);
        })
        .onShutdown(() => {
          events.push('second throws');
          throw new Error('cleanup broke');
        })
        .onShutdown(() => {
          events.push('third');
        }),
    );
    await until(() => orchestrator.registrations().length === 1);
    expect(events).toEqual([]);

    await started.stop();
    await advance(1_000);
    expect(events).toEqual(['first after DELETE ', 'second throws', 'third']);
    expect(records.filter((r) => r.msg === 'shutdown hook failed')).toEqual([
      {
        level: 'error',
        msg: 'shutdown hook failed',
        fields: { error: new Error('cleanup broke') },
      },
    ]);
  });

  it('also runs them when the run ends with an error', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/v1/workers', 1, 400);
    const noop = defineTask({ name: 'noop', handler: () => null });
    let cleaned = 0;
    const started = startWorker(orchestrator, {}, (w) =>
      w.register(noop).onShutdown(() => {
        cleaned++;
      }),
    );
    const rejection = expect(started.done).rejects.toThrow('worker: register');
    await advance(10);
    await rejection;
    expect(cleaned).toBe(1);
  });
});

describe('shutdownSignal and runWorker', () => {
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const saved = new Map<string, NodeJS.SignalsListener[]>();

  beforeEach(() => {
    // The test runner has handlers of its own; they must not see the emitted signals.
    for (const name of signals) {
      saved.set(name, process.listeners(name));
      process.removeAllListeners(name);
    }
  });
  afterEach(() => {
    for (const name of signals) {
      process.removeAllListeners(name);
      for (const listener of saved.get(name) ?? []) process.on(name, listener);
    }
  });

  it.each(signals)('aborts on %s and stops listening afterwards', (name) => {
    const { signal, dispose } = shutdownSignal();
    expect(signal.aborted).toBe(false);
    process.emit(name);
    expect(signal.aborted).toBe(true);
    // Only the first signal is caught: a second one gets Node's default.
    expect(process.listenerCount(name)).toBe(0);
    dispose();
    expect(process.listenerCount('SIGTERM') + process.listenerCount('SIGINT')).toBe(0);
  });

  it('dispose removes the listeners of a signal that never came', () => {
    const { dispose } = shutdownSignal();
    expect(process.listenerCount('SIGTERM')).toBe(1);
    dispose();
    expect(process.listenerCount('SIGTERM')).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('runWorker serves until SIGTERM, then drains and returns 0', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'greet' });
    const greet = defineTask({ name: 'greet', handler: () => 'hi' });
    const exit = runWorker(
      { baseUrl: orchestrator.url, fetch: orchestrator.fetch, logger: silentLogger },
      (w) => w.register(greet),
    );
    await until(() => orchestrator.results().length === 1);
    process.emit('SIGTERM');
    let code: number | undefined;
    void exit.then((c) => {
      code = c;
    });
    await until(() => code !== undefined);
    expect(code).toBe(0);
    expect(sequence(orchestrator).at(-1)).toBe('DELETE ');
    expect(process.listenerCount('SIGTERM')).toBe(0);
  });

  it('runWorker logs "worker stopped" and returns 2 for invalid options and a failing registration', async () => {
    const { logger, records } = captureLogger();
    expect(await runWorker({ baseUrl: '', logger }, () => undefined)).toBe(2);
    expect(records[0]).toMatchObject({ level: 'error', msg: 'worker stopped' });
    expect((records[0]?.fields['error'] as Error).message).toBe(
      'worker: CELLO_ORCHESTRATOR_URL is not set',
    );

    const orchestrator = new FakeOrchestrator();
    expect(
      await runWorker({ baseUrl: orchestrator.url, fetch: orchestrator.fetch, logger }, () => {
        throw new Error('register broke');
      }),
    ).toBe(2);
    expect((records[1]?.fields['error'] as Error).message).toBe('register broke');
  });
});

describe('exitCode', () => {
  it.each([
    [undefined, 0],
    [null, 0],
    [new Error('x'), 2],
    [new TaskFailedError('boom', true), 1],
    [new TaskFailedError('fatal', false), 3],
  ])('maps %o to %i', (error, want) => {
    expect(exitCode(error)).toBe(want);
  });
});
