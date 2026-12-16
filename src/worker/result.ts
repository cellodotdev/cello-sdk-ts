import { isUtf8 } from 'node:buffer';
import { MAX_RETRY_AFTER_MS, NonRetryableError, RetryError } from './outcome.js';

/** The result the worker sends for one task, before it is encoded. */
export interface ResultBody {
  status: 'succeeded' | 'failed' | 'retry';
  /** The output as JSON text; sent as `output`. */
  outputJson?: string;
  outputRef?: string;
  error?: { message: string };
  retryable?: boolean;
  retryAfterSeconds?: number;
  countAttempt?: boolean;
  pauseStage?: boolean;
}

/** Features the orchestrator advertises at registration that change what a result may carry. */
export const FEATURE_RESULT_RETRY = 'result-retry';
export const FEATURE_STAGE_PAUSE = 'stage-pause';
export const FEATURE_STOP_LIST = 'stop-list';
export const FEATURE_DRAIN = 'drain';

/** The `error.message` of a result. The protocol rejects an empty one, so describe the error by type. */
export function messageOf(error: Error): string {
  if (error.message !== '') return error.message;
  return `handler returned an error without a message (${error.constructor.name})`;
}

/** Which outcome fields the orchestrator accepts. */
export interface OutcomeSupport {
  resultRetry: boolean;
  stagePause: boolean;
}

/** An outcome the orchestrator cannot take, reported as a plain failure. */
export interface Downgrade {
  outcome: 'retry' | 'non_retryable' | 'pause_stage';
  feature: string;
}

/** The first error in the `cause` chain of `error` (itself included) that satisfies `test`. */
function findInChain<T extends Error>(
  error: unknown,
  test: (candidate: unknown) => candidate is T,
): T | undefined {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    if (test(current)) return current;
    visited.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const isRetryError = (value: unknown): value is RetryError => value instanceof RetryError;
const isNonRetryable = (value: unknown): value is NonRetryableError =>
  value instanceof NonRetryableError;

/**
 * Maps a handler's outcome to the result the protocol expects. An outcome the orchestrator did
 * not advertise support for is reported as a plain failure instead, and listed in the returned
 * downgrades.
 */
export function newResultBody(
  output: unknown,
  error: Error | undefined,
  support: OutcomeSupport,
): { body: ResultBody; downgrades: Downgrade[] } {
  let failure = error;
  if (failure === undefined) {
    try {
      const outputJson = JSON.stringify(output ?? null) ?? 'null';
      return { body: { status: 'succeeded', outputJson }, downgrades: [] };
    } catch (encodeError) {
      // The engine's message can quote the output, such as the property that closes a cycle. No
      // cause either: findInChain would classify the failure by it.
      const kind =
        encodeError instanceof Error ? encodeError.constructor.name : 'a non-Error value';
      failure = new Error(`encode output: the handler's result is not JSON (${kind})`);
    }
  }
  const failed: ResultBody = { status: 'failed', error: { message: messageOf(failure) } };

  const retry = findInChain(failure, isRetryError);
  if (retry !== undefined) {
    if (!support.resultRetry) {
      return { body: failed, downgrades: [{ outcome: 'retry', feature: FEATURE_RESULT_RETRY }] };
    }
    return retryBody(failure, retry, support);
  }
  if (findInChain(failure, isNonRetryable) !== undefined) {
    if (!support.resultRetry) {
      return {
        body: failed,
        downgrades: [{ outcome: 'non_retryable', feature: FEATURE_RESULT_RETRY }],
      };
    }
    return { body: { ...failed, retryable: false }, downgrades: [] };
  }
  return { body: failed, downgrades: [] };
}

function retryBody(
  failure: Error,
  retry: RetryError,
  support: OutcomeSupport,
): { body: ResultBody; downgrades: Downgrade[] } {
  const body: ResultBody = { status: 'retry', error: { message: messageOf(failure) } };
  if (retry.afterMs !== undefined && retry.afterMs > 0) {
    body.retryAfterSeconds = Math.ceil(Math.min(retry.afterMs, MAX_RETRY_AFTER_MS) / 1000);
  }
  if (!retry.countAttempt) body.countAttempt = false;
  if (!retry.pauseStage) return { body, downgrades: [] };
  if (!support.stagePause) {
    return { body, downgrades: [{ outcome: 'pause_stage', feature: FEATURE_STAGE_PAUSE }] };
  }
  body.pauseStage = true;
  return { body, downgrades: [] };
}

/** The JSON body a result is sent as. */
export function encodeBody(body: ResultBody): string {
  const { outputJson, ...rest } = body;
  const head = JSON.stringify(rest);
  if (outputJson === undefined) return head;
  return `${head.slice(0, -1)},"output":${outputJson}}`;
}

/** The size in bytes of the JSON body the result is sent as. */
export function encodedSize(body: ResultBody): number {
  return Buffer.byteLength(encodeBody(body), 'utf8');
}

/**
 * Shortens the error message of a failed or retry result until its body is at most `limit`
 * bytes, the cap the orchestrator puts on request bodies: a result over the cap would be refused
 * with a 413 and the task would be given up as lost instead of failed.
 */
export function fitMessage(body: ResultBody, limit: number): ResultBody {
  if (body.error === undefined) return body;
  let message = Buffer.from(body.error.message, 'utf8');
  let fitted: ResultBody = body;
  for (
    let size = encodedSize(fitted);
    size > limit && message.length > 0;
    size = encodedSize(fitted)
  ) {
    message = message.subarray(0, message.length - Math.min(size - limit, message.length));
    while (message.length > 0 && !isUtf8(message)) {
      message = message.subarray(0, message.length - 1); // do not end in the middle of a character
    }
    fitted = { ...fitted, error: { message: message.toString('utf8') } };
  }
  if (fitted.error?.message === '' && fitted.status === 'failed') {
    fitted = { ...fitted, error: { message: 'message truncated' } };
  }
  return fitted;
}
