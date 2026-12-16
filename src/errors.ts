/**
 * A failed call to the orchestrator: either a non-2xx response or a transport failure.
 * Catch the subclass that matches what you can do about it: {@link UnavailableError} is worth
 * retrying, {@link RejectedError} is not.
 */
export class OrchestratorError extends Error {
  /** HTTP status; 0 when no response was received. */
  readonly status: number;
  /** Protocol code such as `run_not_found`; empty when the orchestrator sent none. */
  readonly code: string;
  /** The `Retry-After` header of the answer in milliseconds; absent when the header is missing or not a whole number of seconds. */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    status: number,
    code: string,
    options?: ErrorOptions & { retryAfterMs?: number },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/** The orchestrator could not be reached or failed (no response, or a status of 500 and above). */
export class UnavailableError extends OrchestratorError {}

/** The orchestrator refused the request (a 4xx status other than 429). Retrying the same request cannot help. */
export class RejectedError extends OrchestratorError {}

/**
 * 429: the caller sends too fast and nothing was done. Wait `retryAfterMs`, then send again; the
 * SDK never repeats the call itself.
 */
export class RateLimitedError extends OrchestratorError {}

/** 401: the credentials are missing or invalid. */
export class UnauthorizedError extends RejectedError {}

/** 403: the credentials are not enough. */
export class ForbiddenError extends RejectedError {}

/** 404: the resource does not exist. */
export class NotFoundError extends RejectedError {}

/** 409: the request conflicts with the state of the resource. */
export class ConflictError extends RejectedError {}

/**
 * Builds the error class for a failed call. `op` names the call (`client: trigger run`); `text`
 * is the orchestrator's message; `extra.cause` is the transport failure when `status` is 0 and
 * `extra.retryAfterMs` the answer's `Retry-After`.
 */
export function orchestratorError(
  op: string,
  status: number,
  code: string,
  text: string,
  extra: { cause?: unknown; retryAfterMs?: number } = {},
): OrchestratorError {
  const { cause, retryAfterMs } = extra;
  if (status === 0) {
    const detail = cause instanceof Error ? cause.message : text;
    return new UnavailableError(`${op}: orchestrator unreachable: ${detail}`, 0, '', { cause });
  }
  const message =
    code === ''
      ? `${op}: orchestrator returned ${status}: ${text}`
      : `${op}: orchestrator returned ${status} ${code}: ${text}`;
  const options = retryAfterMs === undefined ? undefined : { retryAfterMs };
  switch (true) {
    case status >= 500:
      return new UnavailableError(message, status, code, options);
    case status === 401:
      return new UnauthorizedError(message, status, code, options);
    case status === 403:
      return new ForbiddenError(message, status, code, options);
    case status === 404:
      return new NotFoundError(message, status, code, options);
    case status === 409:
      return new ConflictError(message, status, code, options);
    case status === 429:
      return new RateLimitedError(message, status, code, options);
    default:
      return new RejectedError(message, status, code, options);
  }
}
