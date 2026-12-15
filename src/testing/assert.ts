import { AssertionError } from 'node:assert';
import type { TaskResult } from './task.js';

function describe(result: TaskResult): string {
  return result.error === undefined ? result.status : `${result.status}: ${result.error}`;
}

function expectStatus(result: TaskResult, status: TaskResult['status'], what: string): void {
  if (result.status === status) return;
  throw new AssertionError({
    message: `expected a ${what} result, got ${describe(result)}`,
    actual: result.status,
    expected: status,
    operator: 'strictEqual',
  });
}

function expectField<T>(what: string, actual: T | undefined, expected: T | undefined): void {
  if (expected === undefined || actual === expected) return;
  throw new AssertionError({
    message: `expected ${what} ${String(expected)}, got ${String(actual)}`,
    actual,
    expected,
    operator: 'strictEqual',
  });
}

/** Asserts that the task succeeded and returns its output. */
export function assertSucceeded(result: TaskResult): unknown {
  expectStatus(result, 'succeeded', 'succeeded');
  return result.output;
}

/**
 * Asserts that the task failed. With `retryable: false` it asserts that the failure ends the task
 * whatever the stage's retry policy (`NonRetryableError`); with `retryable: true` that it does not.
 */
export function assertFailed(result: TaskResult, expected: { retryable?: boolean } = {}): void {
  expectStatus(result, 'failed', 'failed');
  expectField('retryable', result.retryable, expected.retryable);
}

/**
 * Asserts that the task asked for another delivery (`RetryError`), optionally whether the
 * delivery counts as an attempt and how long the orchestrator waits.
 */
export function assertRetry(
  result: TaskResult,
  expected: { countAttempt?: boolean; retryAfterSeconds?: number } = {},
): void {
  expectStatus(result, 'retry', 'retry');
  expectField('countAttempt', result.countAttempt, expected.countAttempt);
  expectField('retryAfterSeconds', result.retryAfterSeconds, expected.retryAfterSeconds);
}

/**
 * Asserts that the task was rate limited (`RateLimitError`): a retry that pauses the stage and
 * does not use up an attempt.
 */
export function assertRateLimited(
  result: TaskResult,
  expected: { retryAfterSeconds?: number } = {},
): void {
  expectStatus(result, 'retry', 'rate-limited retry');
  if (!result.pauseStage || result.countAttempt) {
    throw new AssertionError({
      message: `expected a rate-limited retry result, got retry without ${
        result.pauseStage ? 'countAttempt false' : 'pauseStage'
      }`,
      actual: { pauseStage: result.pauseStage, countAttempt: result.countAttempt },
      expected: { pauseStage: true, countAttempt: false },
      operator: 'deepStrictEqual',
    });
  }
  expectField('retryAfterSeconds', result.retryAfterSeconds, expected.retryAfterSeconds);
}
