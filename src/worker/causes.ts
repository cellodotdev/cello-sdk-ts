// Causes a handler's signal aborts with (`ctx.signal.reason`) and the errors `Worker.run` ends with.

/** The orchestrator no longer assigns the task to this worker (run cancelled or failed, timeout). */
export class TaskStoppedError extends Error {
  constructor(message = 'worker: task stopped by the orchestrator', options?: ErrorOptions) {
    super(message, options);
    this.name = 'TaskStoppedError';
  }
}

/** The orchestrator no longer knows this worker. */
export class SessionLostError extends Error {
  constructor(message = 'worker: session lost', options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionLostError';
  }
}

/** The worker is shutting down and the drain timeout elapsed. */
export class ShutdownError extends Error {
  constructor(message = 'worker: shutdown grace period elapsed', options?: ErrorOptions) {
    super(message, options);
    this.name = 'ShutdownError';
  }
}

/** The task ran past the deadline of its delivery. */
export class DeadlineExceededError extends Error {
  constructor(message = 'worker: task deadline exceeded', options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeadlineExceededError';
  }
}

/**
 * What `run` rejects with when a single-task worker ends because its task failed or asked for a
 * retry.
 */
export class TaskFailedError extends Error {
  /** `false` when the task failed without retry: it will not be delivered again. */
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(`worker: task failed: ${message}`, options);
    this.name = 'TaskFailedError';
    this.retryable = retryable;
  }
}
