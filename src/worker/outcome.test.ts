import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NonRetryableError,
  RateLimitError,
  RetryError,
  defineTask,
  nonRetryable,
} from '../index.js';
import { FakeOrchestrator, type FakeOrchestratorOptions } from '../testing/orchestrator.js';
import type { TaskResult } from '../testing/task.js';
import { newResultBody } from './result.js';
import { captureLogger, startWorker, until, useFakeClock } from './session.fixture.js';

const all = { resultRetry: true, stagePause: true };

describe('newResultBody', () => {
  it.each([
    ['unknown error', new Error('boom'), { status: 'failed', error: { message: 'boom' } }],
    [
      'non-retryable',
      new NonRetryableError('fatal'),
      { status: 'failed', error: { message: 'fatal' }, retryable: false },
    ],
    [
      'nonRetryable() wrapper',
      nonRetryable(new TypeError('bad shape')),
      { status: 'failed', error: { message: 'bad shape' }, retryable: false },
    ],
    [
      'retry without a delay',
      new RetryError('later'),
      { status: 'retry', error: { message: 'later' }, countAttempt: false },
    ],
    [
      'retry that counts',
      new RetryError('later', { countAttempt: true, afterMs: 1_500 }),
      { status: 'retry', error: { message: 'later' }, retryAfterSeconds: 2 },
    ],
    [
      'retry beyond the protocol maximum',
      new RetryError('later', { afterMs: 10 * 86_400_000 }),
      {
        status: 'retry',
        error: { message: 'later' },
        countAttempt: false,
        retryAfterSeconds: 86_400,
      },
    ],
    [
      'rate limit',
      new RateLimitError('slow down', { pauseMs: 30_000 }),
      {
        status: 'retry',
        error: { message: 'slow down' },
        retryAfterSeconds: 30,
        countAttempt: false,
        pauseStage: true,
      },
    ],
    [
      'non-retryable wrapped by another error',
      new Error('outer', { cause: new NonRetryableError('inner') }),
      { status: 'failed', error: { message: 'outer' }, retryable: false },
    ],
    [
      'retry wrapped by another error',
      new Error('outer', { cause: new RetryError('inner') }),
      { status: 'retry', error: { message: 'outer' }, countAttempt: false },
    ],
    [
      'retry wins over non-retryable in the same chain',
      new NonRetryableError('outer', { cause: new RetryError('inner') }),
      { status: 'retry', error: { message: 'outer' }, countAttempt: false },
    ],
    [
      'error without a message',
      new RangeError(''),
      {
        status: 'failed',
        error: { message: 'handler returned an error without a message (RangeError)' },
      },
    ],
  ])('maps %s', (_name, error, want) => {
    const { body, downgrades } = newResultBody(undefined, error, all);
    expect(body).toEqual(want);
    expect(downgrades).toEqual([]);
  });

  it('survives a cause cycle', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(newResultBody(undefined, a, all).body.status).toBe('failed');
  });

  it.each([
    ['retry', new RetryError('later'), 'retry', 'result-retry'],
    ['non-retryable', new NonRetryableError('fatal'), 'non_retryable', 'result-retry'],
  ])('downgrades %s without result-retry', (_name, error, outcome, feature) => {
    const { body, downgrades } = newResultBody(undefined, error, {
      resultRetry: false,
      stagePause: true,
    });
    expect(body).toEqual({ status: 'failed', error: { message: error.message } });
    expect(downgrades).toEqual([{ outcome, feature }]);
  });

  it('keeps the retry but drops the stage pause without stage-pause', () => {
    const { body, downgrades } = newResultBody(
      undefined,
      new RateLimitError('slow', { pauseMs: 1_000 }),
      {
        resultRetry: true,
        stagePause: false,
      },
    );
    expect(body).toEqual({
      status: 'retry',
      error: { message: 'slow' },
      retryAfterSeconds: 1,
      countAttempt: false,
    });
    expect(downgrades).toEqual([{ outcome: 'pause_stage', feature: 'stage-pause' }]);
  });
});

describe('outcomes reported to the orchestrator', () => {
  beforeEach(useFakeClock);
  afterEach(() => {
    vi.useRealTimers();
  });

  async function reported(
    error: Error,
    options: FakeOrchestratorOptions = {},
  ): Promise<{ result: TaskResult; warnings: string[] }> {
    const orchestrator = new FakeOrchestrator(options);
    orchestrator.enqueue({ name: 'task' });
    const { logger, records } = captureLogger();
    const task = defineTask({
      name: 'task',
      handler: () => {
        throw error;
      },
    });
    const started = startWorker(orchestrator, { logger }, (w) => w.register(task));
    await until(() => orchestrator.results().length === 1);
    await started.stop();
    return {
      result: orchestrator.results()[0] as TaskResult,
      warnings: records
        .filter((r) => r.msg === 'outcome downgraded')
        .map((r) => JSON.stringify({ outcome: r.fields['outcome'], feature: r.fields['feature'] })),
    };
  }

  it('reports NonRetryableError as failed with retryable false', async () => {
    const { result } = await reported(new NonRetryableError('fatal'));
    expect(result).toMatchObject({ status: 'failed', retryable: false, error: 'fatal' });
  });

  it('reports RateLimitError as an uncounted retry that pauses the stage', async () => {
    const { result } = await reported(new RateLimitError('slow down', { pauseMs: 30_000 }));
    expect(result).toMatchObject({
      status: 'retry',
      countAttempt: false,
      pauseStage: true,
      retryAfterSeconds: 30,
    });
  });

  it('reports an unknown error as a retryable failure', async () => {
    const { result } = await reported(new Error('boom'));
    expect(result).toMatchObject({ status: 'failed', retryable: true });
  });

  it('classifies an error wrapped through its cause', async () => {
    const { result } = await reported(
      new Error('wrapped', { cause: new NonRetryableError('inner') }),
    );
    expect(result).toMatchObject({ status: 'failed', retryable: false, error: 'wrapped' });
  });

  it('reports a plain failure and warns when the orchestrator has no features', async () => {
    const retry = await reported(new RetryError('later'), { features: [] });
    expect(retry.result).toMatchObject({ status: 'failed', retryable: true });
    expect(retry.warnings).toEqual(['{"outcome":"retry","feature":"result-retry"}']);

    const fatal = await reported(new NonRetryableError('fatal'), { features: [] });
    expect(fatal.result).toMatchObject({ status: 'failed', retryable: true });
    expect(fatal.warnings).toEqual(['{"outcome":"non_retryable","feature":"result-retry"}']);

    const limited = await reported(new RateLimitError('slow', { pauseMs: 30_000 }), {
      features: ['result-retry'],
    });
    expect(limited.result).toMatchObject({ status: 'retry', pauseStage: false });
    expect(limited.warnings).toEqual(['{"outcome":"pause_stage","feature":"stage-pause"}']);
  });
});
