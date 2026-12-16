/** The longest `retryAfterSeconds` the protocol accepts, in milliseconds. */
export const MAX_RETRY_AFTER_MS = 86_400_000;

/**
 * Throw it from a handler to end the task as failed whatever the stage's retry policy. It works
 * through `cause` chains, so wrapping it in another error keeps its meaning. The message is
 * stored with the run and shown to everyone who may read it: never put the task's input or
 * output into it.
 */
export class NonRetryableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NonRetryableError';
  }
}

/** Wraps `err` so that its task ends failed without another delivery. */
export function nonRetryable(err: unknown): NonRetryableError {
  return new NonRetryableError(err instanceof Error ? err.message : String(err), { cause: err });
}

/** Options of a {@link RetryError}. */
export interface RetryOptions {
  /** Wait this long before the next delivery; default: the stage's backoff. */
  afterMs?: number;
  /** `true`: the delivery uses up an attempt. Default `false`. */
  countAttempt?: boolean;
  cause?: unknown;
}

/**
 * Throw it from a handler to ask for another delivery instead of failing the task. By default it
 * does not use up an attempt. The message is stored with the run and shown to everyone who may
 * read it: never put the task's input or output into it.
 */
export class RetryError extends Error {
  /** How long the orchestrator waits before the next delivery; absent: the stage's backoff decides. */
  readonly afterMs: number | undefined;
  /** Whether the delivery uses up an attempt. */
  readonly countAttempt: boolean;
  /** Whether the stage's queue pauses; only a {@link RateLimitError} does. */
  readonly pauseStage: boolean = false;

  constructor(message = 'retry requested', options: RetryOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'RetryError';
    this.afterMs = options.afterMs;
    this.countAttempt = options.countAttempt ?? false;
  }
}

/** Options of a {@link RateLimitError}. */
export interface RateLimitOptions {
  /** How long the stage's queue pauses; default: the stage's `rateLimit.pause`. */
  pauseMs?: number;
  cause?: unknown;
}

/**
 * Throw it when a provider throttled the worker: the task is delivered again without using up an
 * attempt, and the stage's queue pauses when the stage declares `rateLimit.pause`.
 */
export class RateLimitError extends RetryError {
  override readonly pauseStage = true;

  constructor(message = 'rate limited', options: RateLimitOptions = {}) {
    super(message, {
      afterMs: options.pauseMs,
      countAttempt: false,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = 'RateLimitError';
  }
}
