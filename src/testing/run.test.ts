import { AssertionError } from 'node:assert';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { NonRetryableError, RateLimitError, RetryError, defineTask, type Task } from '../index.js';
import {
  type TaskResult,
  assertFailed,
  assertRateLimited,
  assertRetry,
  assertSucceeded,
  runTask,
} from './index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const greet = defineTask({
  name: 'greet',
  input: z.object({ name: z.string() }),
  handler: (input) => `hello ${input.name}`,
});

describe('runTask', () => {
  it('checks the output of a handler without any network', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('the network was used');
    });
    const result = await runTask(greet, { input: { name: 'ada' } });
    expect(assertSucceeded(result)).toBe('hello ada');
    expect(result).toMatchObject({ taskName: 'greet', status: 'succeeded' });
  });

  it('reports invalid input as a failure without retry', async () => {
    const result = await runTask(greet, { input: { name: 7 } });
    assertFailed(result, { retryable: false });
    expect(result.error).toMatch(/^task greet: invalid input: 1 issue: \* \(invalid_type\)$/);
  });

  it('reports a failing handler as a retryable failure', async () => {
    const boom = defineTask({
      name: 'boom',
      handler: () => {
        throw new Error('boom');
      },
    });
    const result = await runTask(boom);
    assertFailed(result, { retryable: true });
    expect(result.error).toBe('boom');
  });

  it('shows the attempt, the deadline and the origin of the task to the handler', async () => {
    let seen: Task | undefined;
    const meta = defineTask({
      name: 'meta',
      handler: (_input, ctx) => {
        seen = ctx.task;
        return null;
      },
    });
    const deadline = new Date(Date.now() + 60_000);
    await runTask(meta, {
      attempt: 3,
      maxAttempts: 5,
      deadline,
      runId: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stageIndex: 1,
      batchIndex: 2,
      batchCount: 4,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
    expect(seen).toMatchObject({
      attempt: 3,
      maxAttempts: 5,
      runId: 'run-1',
      namespace: 'prod',
      pipeline: 'ingest',
      stage: 'meta',
      stageIndex: 1,
      batchIndex: 2,
      batchCount: 4,
    });
    expect(seen?.deadline?.getTime()).toBe(deadline.getTime());
  });

  it('lets the handler see an already aborted signal', async () => {
    let aborted: boolean | undefined;
    let reason: unknown;
    const watch = defineTask({
      name: 'watch',
      handler: (_input, ctx) => {
        aborted = ctx.signal.aborted;
        reason = ctx.signal.reason;
        return ctx.signal.aborted ? 'stopped early' : 'ran to the end';
      },
    });
    const cancelled = new Error('run cancelled');
    const result = await runTask(watch, { signal: AbortSignal.abort(cancelled) });
    expect(aborted).toBe(true);
    expect(reason).toBe(cancelled);
    expect(assertSucceeded(result)).toBe('stopped early');
  });

  it('aborts a running handler when the signal aborts later', async () => {
    const controller = new AbortController();
    const wait = defineTask({
      name: 'wait',
      handler: (_input, ctx) =>
        new Promise<string>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve('aborted'));
          setTimeout(() => controller.abort(), 10);
        }),
    });
    expect(assertSucceeded(await runTask(wait, { signal: controller.signal }))).toBe('aborted');
  });

  it('maps the outcome errors to results the assertions understand', async () => {
    const failing = (error: Error) =>
      defineTask({
        name: 'job',
        handler: () => {
          throw error;
        },
      });
    assertFailed(await runTask(failing(new NonRetryableError('fatal'))), { retryable: false });
    assertRetry(await runTask(failing(new RetryError('later', { afterMs: 5_000 }))), {
      countAttempt: false,
      retryAfterSeconds: 5,
    });
    assertRetry(await runTask(failing(new RetryError('later', { countAttempt: true }))), {
      countAttempt: true,
    });
    assertRateLimited(await runTask(failing(new RateLimitError('slow', { pauseMs: 30_000 }))), {
      retryAfterSeconds: 30,
    });
  });

  it('runs against an orchestrator without the retry features', async () => {
    const failing = defineTask({
      name: 'job',
      handler: () => {
        throw new NonRetryableError('fatal');
      },
    });
    assertFailed(await runTask(failing, { features: [] }), { retryable: true });
  });

  it('rejects, instead of returning a result, when the task name is invalid', async () => {
    await expect(runTask(defineTask({ name: 'Bad Name', handler: () => null }))).rejects.toThrow(
      'worker: register "Bad Name": task name must match',
    );
  });

  it('rejects when the task ends without a result', async () => {
    const hang = defineTask({
      name: 'hang',
      handler: (_input, ctx) =>
        new Promise<null>((resolve) => ctx.signal.addEventListener('abort', () => resolve(null))),
    });
    await expect(
      // No stop list: the worker releases a task past its deadline at once.
      runTask(hang, { deadline: new Date(Date.now() + 100), features: [] }),
    ).rejects.toThrow('testing: task "hang" ended without a result: timeout');
  });
});

describe('assertions', () => {
  const result = (extra: Partial<TaskResult>): TaskResult => ({
    workerId: 'w',
    taskId: 't',
    taskName: 'job',
    status: 'succeeded',
    retryable: true,
    countAttempt: true,
    pauseStage: false,
    ...extra,
  });

  it('return the output of a succeeded result', () => {
    expect(assertSucceeded(result({ output: { a: 1 } }))).toEqual({ a: 1 });
  });

  it.each([
    [
      () => assertSucceeded(result({ status: 'failed', error: 'boom' })),
      'expected a succeeded result, got failed: boom',
    ],
    [
      () => assertFailed(result({ status: 'retry', error: 'later' })),
      'expected a failed result, got retry: later',
    ],
    [() => assertRetry(result({ status: 'succeeded' })), 'expected a retry result, got succeeded'],
    [
      () => assertRateLimited(result({ status: 'retry', countAttempt: false })),
      'expected a rate-limited retry result, got retry without pauseStage',
    ],
    [
      () => assertRateLimited(result({ status: 'retry', pauseStage: true })),
      'expected a rate-limited retry result, got retry without countAttempt false',
    ],
    [
      () =>
        assertFailed(result({ status: 'failed', error: 'x', retryable: true }), {
          retryable: false,
        }),
      'expected retryable false, got true',
    ],
    [
      () =>
        assertRetry(result({ status: 'retry', retryAfterSeconds: 3 }), { retryAfterSeconds: 5 }),
      'expected retryAfterSeconds 5, got 3',
    ],
  ])('throw an AssertionError that says what was wrong', (call, message) => {
    expect(call).toThrow(AssertionError);
    expect(call).toThrow(message);
  });
});

describe('the root entry point', () => {
  it('does not export the test kit', async () => {
    const root = Object.keys(await import('../index.js'));
    for (const name of [
      'FakeOrchestrator',
      'runTask',
      'assertSucceeded',
      'assertFailed',
      'assertRetry',
      'assertRateLimited',
    ]) {
      expect(root).not.toContain(name);
    }
  });
});
