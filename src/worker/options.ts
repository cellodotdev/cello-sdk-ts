import { hostname } from 'node:os';
import { type CredentialSource, credentialsFromEnv } from '../credentials.js';
import { isDnsLabel, isDnsSubdomain } from '../dns.js';
import { type Logger, jsonLogger } from '../logger.js';
import { parseBaseUrl } from '../transport.js';
import type { TaskContext } from './define.js';
import type { Task } from './task.js';

/** The statuses a task can end with, as passed to {@link Metrics.taskFinished}. */
export type TaskStatus = 'succeeded' | 'failed' | 'retry' | 'dropped';

/**
 * Receives the lifecycle of every task. `dropped` means the worker reported nothing, or the
 * orchestrator refused the result. `@cellodotdev/cello-sdk/prometheus` implements it for
 * Prometheus.
 */
export interface Metrics {
  /** Called when a task is received, before its handler runs. */
  taskStarted(taskName: string): void;
  /**
   * Called once per task that `taskStarted` announced, with the status that was reported, or
   * `dropped`, and the time since the task was received.
   */
  taskFinished(taskName: string, status: TaskStatus, durationMs: number): void;
}

/**
 * Wraps the registered handler, validation included: it sees the task context and may change it,
 * and the result. Call `next` to continue the chain. The first interceptor of
 * {@link WorkerOptions.interceptors} is the outermost.
 * `@cellodotdev/cello-sdk/otel` provides a tracing one.
 */
export type Interceptor = (
  ctx: TaskContext,
  next: (ctx: TaskContext) => Promise<unknown>,
) => Promise<unknown>;

/** How long a worker process lives. */
export type Lifecycle = 'long-running' | 'single-task';

/** Bounds how often a call that failed on the network or with a 5xx is repeated. */
export interface RetryPolicy {
  /** Tries in total. Default 5. */
  maxAttempts?: number;
  /**
   * Delay before the second try, doubling after every try. A 503 that carries `Retry-After` is
   * repeated after that delay and is not counted. Default 1000.
   */
  initialDelayMs?: number;
}

/** Options of a {@link Worker}. All are optional when `CELLO_ORCHESTRATOR_URL` is set. */
export interface WorkerOptions {
  /** Default: `CELLO_ORCHESTRATOR_URL`. */
  baseUrl?: string;
  /**
   * Restricts the worker to the queue of one pipeline; every registration sends it.
   * `CELLO_WORKER_NAMESPACE` and `CELLO_WORKER_PIPELINE` together override it.
   */
  scope?: QueueScope;
  /** Default: the host name, `worker` when that is empty. */
  name?: string;
  /**
   * `long-running` (default) workers serve tasks until shut down and register again after losing
   * their session. `single-task` workers handle one task and end; the orchestrator requires
   * capacity 1 for them.
   */
  lifecycle?: Lifecycle;
  /**
   * Concurrent tasks of the shared registration, which serves every task registered without a
   * `concurrency`. `CELLO_WORKER_CAPACITY` (1 to 1024) overrides it. Default 1.
   */
  capacity?: number;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Timeout of every call except the long poll. Default 10000. */
  requestTimeoutMs?: number;
  /** Added to the orchestrator's `pollTimeoutSeconds`. Default 10000. */
  pollTimeoutMarginMs?: number;
  /** Retries of the result, the output upload and the input fetch. */
  resultRetry?: RetryPolicy;
  /**
   * Supplies the bearer token sent with every request. Default: `credentialsFromEnv()`, which
   * reads `CELLO_TOKEN_FILE` or `CELLO_TOKEN` and sends nothing when neither is set. `null`
   * sends nothing whatever the environment says.
   */
  credentials?: CredentialSource | null;
  /** Default: JSON lines on standard error. */
  logger?: Logger;
  /** Receives task starts and ends. Default: none. */
  metrics?: Metrics;
  /** Wrap every handler; the first is the outermost. */
  interceptors?: readonly Interceptor[];
  /**
   * Called once for every result the worker is about to send as failed (handler errors, a missing
   * handler, an output that does not encode or validate, an upload the orchestrator refused) with
   * the error and the task, before the result is sent: the place for an error reporter such as
   * Sentry. It is not called for a result of status `retry`. A throw or rejection is logged and
   * the result is still sent. The message of the error is stored with the run and shown to
   * everyone who may read it: never put the task's input or output into it.
   */
  onFailure?: (error: unknown, task: Task) => void | Promise<void>;
  /**
   * How long a shutdown waits for running handlers before it aborts them with a
   * `ShutdownError`. Default 20000, which leaves room for the 2 s the handlers get to return and
   * the 5 s deregistration inside Kubernetes' default `terminationGracePeriodSeconds` of 30.
   * `Infinity` waits without limit.
   */
  drainTimeoutMs?: number;
}

export interface ResolvedOptions {
  baseUrl: string;
  name: string;
  lifecycle: Lifecycle;
  capacity: number;
  fetch: typeof fetch;
  requestTimeoutMs: number;
  pollTimeoutMarginMs: number;
  resultRetry: Required<RetryPolicy>;
  credentials: CredentialSource | undefined;
  logger: Logger;
  metrics: Metrics | undefined;
  interceptors: readonly Interceptor[];
  onFailure: ((error: unknown, task: Task) => void | Promise<void>) | undefined;
  drainTimeoutMs: number;
  scope: QueueScope | undefined;
}

const defaultRequestTimeoutMs = 10_000;
const defaultPollTimeoutMarginMs = 10_000;
const defaultResultAttempts = 5;
const defaultResultDelayMs = 1_000;
const defaultDrainTimeoutMs = 20_000;

/** Registration limits of the protocol. */
export const MIN_CAPACITY = 1;
export const MAX_CAPACITY = 1024;
export const MAX_REGISTERED_TASKS = 64;

/** Injected into workers the orchestrator manages; it wins over the code so that the Deployment, not the image, sets the concurrency. */
const capacityEnv = 'CELLO_WORKER_CAPACITY';

/** Injected into workers the orchestrator manages: the pipeline stage queue they serve and their drain budget. */
const scopeNamespaceEnv = 'CELLO_WORKER_NAMESPACE';
const scopePipelineEnv = 'CELLO_WORKER_PIPELINE';
const drainTimeoutEnv = 'CELLO_WORKER_DRAIN_TIMEOUT_SECONDS';
const minDrainTimeoutSeconds = 1;
const maxDrainTimeoutSeconds = 86_400;

/** The pipeline stage queue a managed worker serves, sent at registration. */
export interface QueueScope {
  namespace: string;
  pipeline: string;
}

/**
 * Picks the queue scope: the two variables together win over the option; one without the other
 * is an error. The chosen scope must be what the orchestrator accepts at registration.
 */
export function resolveScope(
  option: QueueScope | undefined,
  env: NodeJS.ProcessEnv,
): QueueScope | undefined {
  const namespaceFromEnv = env[scopeNamespaceEnv] ?? '';
  const pipelineFromEnv = env[scopePipelineEnv] ?? '';
  if ((namespaceFromEnv === '') !== (pipelineFromEnv === '')) {
    throw new Error(`worker: ${scopeNamespaceEnv} and ${scopePipelineEnv} must be set together`);
  }
  const scope =
    namespaceFromEnv === '' ? option : { namespace: namespaceFromEnv, pipeline: pipelineFromEnv };
  if (scope === undefined) return undefined;
  if (!isDnsLabel(scope.namespace)) {
    throw new Error(
      `worker: scope namespace ${JSON.stringify(scope.namespace)} is not a DNS-1123 label`,
    );
  }
  if (!isDnsSubdomain(scope.pipeline)) {
    throw new Error(
      `worker: scope pipeline ${JSON.stringify(scope.pipeline)} is not a DNS-1123 subdomain`,
    );
  }
  return { namespace: scope.namespace, pipeline: scope.pipeline };
}

/** Applies `CELLO_WORKER_DRAIN_TIMEOUT_SECONDS` over the option and returns milliseconds. */
export function resolveDrainTimeoutMs(option: number, env: NodeJS.ProcessEnv): number {
  const fromEnv = env[drainTimeoutEnv];
  if (fromEnv === undefined || fromEnv === '') return option;
  const seconds = /^\d+$/.test(fromEnv) ? Number(fromEnv) : Number.NaN;
  if (!(seconds >= minDrainTimeoutSeconds && seconds <= maxDrainTimeoutSeconds)) {
    throw new Error(
      `worker: ${drainTimeoutEnv}=${JSON.stringify(fromEnv)} is not an integer from ${minDrainTimeoutSeconds} to ${maxDrainTimeoutSeconds}`,
    );
  }
  return seconds * 1000;
}

export function isCapacity(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_CAPACITY && value <= MAX_CAPACITY;
}

/**
 * Applies `CELLO_WORKER_CAPACITY` over the option, defaulting to 1, and checks the range the
 * orchestrator accepts at registration.
 */
export function resolveCapacity(option: number | undefined, env: NodeJS.ProcessEnv): number {
  const fromEnv = env[capacityEnv];
  if (fromEnv !== undefined && fromEnv !== '') {
    const value = /^\d+$/.test(fromEnv) ? Number(fromEnv) : Number.NaN;
    if (!isCapacity(value)) {
      throw new Error(
        `worker: ${capacityEnv}=${JSON.stringify(fromEnv)} is not an integer from ${MIN_CAPACITY} to ${MAX_CAPACITY}`,
      );
    }
    return value;
  }
  if (option === undefined) return MIN_CAPACITY;
  if (!isCapacity(option)) {
    throw new Error(
      `worker: capacity ${option} is not an integer from ${MIN_CAPACITY} to ${MAX_CAPACITY}`,
    );
  }
  return option;
}

export function resolveOptions(options: WorkerOptions): ResolvedOptions {
  const raw = options.baseUrl ?? process.env['CELLO_ORCHESTRATOR_URL'] ?? '';
  if (raw === '') throw new Error('worker: CELLO_ORCHESTRATOR_URL is not set');
  let baseUrl: string;
  try {
    baseUrl = parseBaseUrl(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`worker: orchestrator URL: ${reason}`, { cause: error });
  }
  const lifecycle = options.lifecycle ?? 'long-running';
  if (lifecycle !== 'long-running' && lifecycle !== 'single-task') {
    throw new Error(
      `worker: unknown lifecycle ${JSON.stringify(lifecycle)} (want "long-running" or "single-task")`,
    );
  }
  const capacity = resolveCapacity(options.capacity, process.env);
  if (lifecycle === 'single-task' && capacity !== 1) {
    throw new Error('worker: single-task lifecycle requires capacity 1');
  }
  const scope = resolveScope(options.scope, process.env);
  const drainTimeoutMs = resolveDrainTimeoutMs(
    options.drainTimeoutMs ?? defaultDrainTimeoutMs,
    process.env,
  );
  if (!(drainTimeoutMs >= 0)) throw new Error('worker: drainTimeoutMs must be 0 or more');
  return {
    baseUrl,
    name: options.name || hostname() || 'worker',
    lifecycle,
    capacity,
    fetch: options.fetch ?? globalThis.fetch,
    requestTimeoutMs: options.requestTimeoutMs ?? defaultRequestTimeoutMs,
    pollTimeoutMarginMs: options.pollTimeoutMarginMs ?? defaultPollTimeoutMarginMs,
    resultRetry: {
      maxAttempts: options.resultRetry?.maxAttempts ?? defaultResultAttempts,
      initialDelayMs: options.resultRetry?.initialDelayMs ?? defaultResultDelayMs,
    },
    credentials:
      options.credentials === null ? undefined : (options.credentials ?? credentialsFromEnv()),
    logger: options.logger ?? jsonLogger(),
    metrics: options.metrics,
    interceptors: options.interceptors ?? [],
    onFailure: options.onFailure,
    drainTimeoutMs,
    scope,
  };
}
