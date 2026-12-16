import { sleep } from '../clock.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  OrchestratorError,
  UnauthorizedError,
  UnavailableError,
} from '../errors.js';
import { isRecord } from '../guards.js';
import { type Logger, withFields } from '../logger.js';
import { PROTOCOL_VERSIONS } from '../protocol.js';
import type { Transport } from '../transport.js';
import {
  DeadlineExceededError,
  SessionLostError,
  ShutdownError,
  TaskFailedError,
  TaskStoppedError,
} from './causes.js';
import { taskStorage } from './current.js';
import { type TaskContext, type TaskDefinition, runDefinition } from './define.js';
import { NonRetryableError } from './outcome.js';
import type { ResolvedOptions, RetryPolicy, TaskStatus } from './options.js';
import {
  FEATURE_DRAIN,
  FEATURE_RESULT_RETRY,
  FEATURE_STOP_LIST,
  FEATURE_STAGE_PAUSE,
  type ResultBody,
  encodeBody,
  encodedSize,
  fitMessage,
  messageOf,
  newResultBody,
} from './result.js';
import { Slots } from './slots.js';
import { type Task, parseTasks } from './task.js';

const maxRegisterDelayMs = 10_000;
const deregisterTimeoutMs = 5_000;
/** What cancelled handlers get to return before the worker deregisters. */
const cancelGraceMs = 2_000;
const defaultMaxInlineBytes = 1 << 20;
const defaultHeartbeatSeconds = 10;
const defaultPollTimeoutSeconds = 20;
const pollRetryDelayMs = 1_000;
/** The wait after a 503 without `Retry-After`: the protocol's 5 s for `unavailable`, 1 s for `shutting_down`. */
const unavailableWaitMs = 5_000;
const shuttingDownWaitMs = 1_000;
/** The longest delay setTimeout takes; a longer one fires at once. */
const maxTimerMs = 2 ** 31 - 1;

/** What the registrations of one worker share. */
export interface Runtime {
  readonly options: ResolvedOptions;
  readonly transport: Transport;
  readonly definitions: ReadonlyMap<string, TaskDefinition<unknown, unknown>>;
}

interface Registration {
  workerId: string;
  heartbeatIntervalSeconds: number;
  pollTimeoutSeconds: number;
  maxInlineBytes: number;
  maxPayloadBytes: number;
  protocolVersion: string;
  features: string[];
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && value > 0 ? value : fallback;
}

function parseRegistration(body: unknown): Registration {
  if (!isRecord(body) || typeof body['workerId'] !== 'string' || body['workerId'] === '') {
    throw new Error('worker: register: response has no workerId');
  }
  return {
    workerId: body['workerId'],
    heartbeatIntervalSeconds: positiveNumber(
      body['heartbeatIntervalSeconds'],
      defaultHeartbeatSeconds,
    ),
    pollTimeoutSeconds: positiveNumber(body['pollTimeoutSeconds'], defaultPollTimeoutSeconds),
    maxInlineBytes: positiveNumber(body['maxInlineBytes'], defaultMaxInlineBytes),
    maxPayloadBytes: typeof body['maxPayloadBytes'] === 'number' ? body['maxPayloadBytes'] : 0,
    protocolVersion:
      typeof body['protocolVersion'] === 'string' && body['protocolVersion'] !== ''
        ? body['protocolVersion']
        : '1.0',
    features: Array.isArray(body['features'])
      ? body['features'].filter((feature): feature is string => typeof feature === 'string')
      : [],
  };
}

function parseStopTaskIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body['stopTaskIds'])) return [];
  return body['stopTaskIds'].filter((id): id is string => typeof id === 'string');
}

/** The orchestrator forgot this worker: the session is lost. */
function isWorkerNotFound(error: unknown): boolean {
  return error instanceof NotFoundError && error.code === 'worker_not_found';
}

/** The orchestrator dropped the task: it no longer assigns it here, or its input is gone. */
function isInputGone(error: unknown): boolean {
  return (
    (error instanceof ConflictError && error.code === 'task_not_assigned') ||
    (error instanceof NotFoundError && error.code === 'payload_not_found')
  );
}

/** The orchestrator rejected the worker's credentials. Retrying cannot help. */
function isRefused(error: unknown): boolean {
  return error instanceof UnauthorizedError || error instanceof ForbiddenError;
}

/** The `Retry-After` of a 503 answer: the orchestrator says when to come back. */
function retryAfterOf(error: unknown): number | undefined {
  return error instanceof UnavailableError && error.status === 503 ? error.retryAfterMs : undefined;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Calls `fn` again after a network error or a 5xx, up to `policy.maxAttempts` tries with doubling
 * delay. A 503 that carries `Retry-After` waits at least that long and counts as no try; the
 * signal bounds it. Anything else, or an aborted signal, ends it at once.
 */
async function retryTransient<T>(
  signal: AbortSignal,
  policy: Required<RetryPolicy>,
  fn: () => Promise<T>,
): Promise<T> {
  let delay = policy.initialDelayMs;
  let attempt = 1;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof UnavailableError) || signal.aborted) throw error;
      const retryAfter = retryAfterOf(error);
      if (retryAfter !== undefined) {
        if (!(await sleep(Math.max(delay, retryAfter), signal))) throw signal.reason;
        continue;
      }
      if (attempt >= policy.maxAttempts) throw error;
      if (!(await sleep(delay, signal))) throw signal.reason;
      delay *= 2;
      attempt++;
    }
  }
}

/** Resolves `true` when `promise` settles within `ms`, `false` when the time runs out first. */
async function raceTimer(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const timeout = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => timeout.resolve(false), ms);
  try {
    return await Promise.race([promise.then(() => true), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The session's handle on a task between receipt and report. */
class ActiveTask {
  private readonly controller = new AbortController();
  /** Aborts with the cause when the task is stopped, lost or shut down. */
  readonly signal: AbortSignal;
  /** Resolves when the stop list names the task or a newer delivery replaces it. */
  readonly stopped: Promise<void>;
  private markStopped!: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(sessionTasks: AbortSignal) {
    this.signal = AbortSignal.any([sessionTasks, this.controller.signal]);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.stopped = promise;
    this.markStopped = resolve;
  }

  abort(cause: unknown): void {
    this.controller.abort(cause);
  }

  /** Aborts the task with a {@link DeadlineExceededError} when `deadline` passes. */
  armDeadline(deadline: Date): void {
    const arm = (): void => {
      const remaining = deadline.getTime() - Date.now();
      if (remaining <= 0) {
        this.abort(new DeadlineExceededError());
        return;
      }
      this.timer = setTimeout(arm, Math.min(remaining, maxTimerMs));
    };
    arm();
  }

  /** Ends the deadline timer without aborting the task. */
  release(): void {
    clearTimeout(this.timer);
  }

  stop(): void {
    this.abort(new TaskStoppedError());
    this.markStopped();
  }
}

/** One registration: a set of task names served up to a capacity. */
export class Pool {
  readonly runtime: Runtime;
  readonly tasks: readonly string[];
  readonly capacity: number;

  constructor(runtime: Runtime, tasks: readonly string[], capacity: number) {
    this.runtime = runtime;
    this.tasks = tasks;
    this.capacity = capacity;
  }

  /** Keeps one registration alive; a long-running worker registers again after losing its session. */
  async run(signal: AbortSignal): Promise<void> {
    for (;;) {
      try {
        await this.session(signal);
        return;
      } catch (error) {
        if (
          !(error instanceof SessionLostError) ||
          this.runtime.options.lifecycle === 'single-task'
        ) {
          throw error;
        }
        this.runtime.options.logger.warn('session lost; registering again');
      }
    }
  }

  /** One registration: register, heartbeat, poll and run until shutdown or loss. */
  private async session(signal: AbortSignal): Promise<void> {
    const registration = await this.register(signal);
    if (registration === undefined) return this.shutdownResult(); // shut down before registering
    await new Session(this, registration).serve(signal);
  }

  /**
   * What a pool does after a graceful shutdown. A single-task worker that is shut down before its
   * task was reported did not succeed: resolving would let a Kubernetes Job count the unfinished
   * task as done.
   */
  shutdownResult(): void {
    if (this.runtime.options.lifecycle === 'single-task') {
      throw new ShutdownError('worker: single-task worker shut down before its task was reported');
    }
  }

  /** Retries on network errors and 5xx with backoff from 1 s to 10 s; anything else is fatal. */
  private async register(signal: AbortSignal): Promise<Registration | undefined> {
    const { options, transport } = this.runtime;
    const request = {
      name: options.name,
      tasks: [...this.tasks],
      capacity: this.capacity,
      lifecycle: options.lifecycle,
      protocolVersions: PROTOCOL_VERSIONS,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
    };
    let delay = 1_000;
    for (;;) {
      try {
        const response = await transport.json<unknown>({
          op: 'worker: register',
          method: 'POST',
          path: '/v1/workers',
          timeoutMs: options.requestTimeoutMs,
          json: request,
          signal,
        });
        return parseRegistration(response);
      } catch (error) {
        if (signal.aborted) return undefined;
        if (!(error instanceof UnavailableError)) throw error;
        const wait = Math.max(delay, retryAfterOf(error) ?? 0);
        options.logger.warn('register failed; retrying', { error, delay_ms: wait });
        if (!(await sleep(wait, signal))) return undefined;
        delay = Math.min(delay * 2, maxRegisterDelayMs);
      }
    }
  }
}

class Session {
  private readonly options: ResolvedOptions;
  private readonly transport: Transport;
  private readonly id: string;
  private readonly log: Logger;
  private readonly slots: Slots;
  private readonly handlers = new Set<Promise<void>>();
  /** Not aborted by shutdown; aborted when the session ends. */
  private readonly tasksController = new AbortController();
  private readonly pollController = new AbortController();
  private readonly active = new Map<string, ActiveTask>();
  private readonly features: ReadonlySet<string>;
  private readonly maxInlineBytes: number;
  private readonly maxPayloadBytes: number;
  /** Resolves when the session's tasks are aborted: the session ended or the shutdown timed out. */
  private readonly tasksEnded: Promise<void>;
  /** Single-task: the orchestrator accepted the first result. */
  private finished = false;
  /** Single-task: what `run` rejects with for that result; undefined for success. */
  private taskError: TaskFailedError | undefined;
  private ended = false;
  private endError: unknown;

  private readonly pool: Pool;
  private readonly registration: Registration;

  constructor(pool: Pool, registration: Registration) {
    this.pool = pool;
    this.registration = registration;
    this.options = pool.runtime.options;
    this.transport = pool.runtime.transport;
    this.id = registration.workerId;
    this.log = withFields(this.options.logger, { worker_id: this.id });
    this.slots = new Slots(pool.capacity);
    this.features = new Set(registration.features);
    this.maxInlineBytes = registration.maxInlineBytes;
    this.maxPayloadBytes = registration.maxPayloadBytes;
    const tasksEnded = Promise.withResolvers<void>();
    this.tasksEnded = tasksEnded.promise;
    this.tasksController.signal.addEventListener('abort', () => tasksEnded.resolve(), {
      once: true,
    });
  }

  async serve(shutdown: AbortSignal): Promise<void> {
    this.log.info('registered', {
      tasks: this.pool.tasks,
      capacity: this.pool.capacity,
      protocol_version: this.registration.protocolVersion,
    });
    // Handlers and heartbeats outlive `shutdown` so that a shutdown drains instead of aborting running tasks.
    const stopHeartbeat = new AbortController();
    const heartbeatSignal = AbortSignal.any([this.tasksController.signal, stopHeartbeat.signal]);
    const heartbeatDone = this.heartbeatLoop(
      heartbeatSignal,
      this.registration.heartbeatIntervalSeconds * 1_000,
    );
    try {
      const pollSignal = AbortSignal.any([shutdown, this.pollController.signal]);
      await this.pollLoop(
        pollSignal,
        this.registration.pollTimeoutSeconds * 1_000 + this.options.pollTimeoutMarginMs,
      );
      // The drain budget covers the drain request too, so the whole shutdown stays within
      // drainTimeoutMs plus the grace for cancelled handlers and the deregistration.
      const drainBy = Number.isFinite(this.options.drainTimeoutMs)
        ? Date.now() + this.options.drainTimeoutMs
        : undefined;
      if (!this.ended && shutdown.aborted) await this.drain();
      await this.waitForHandlers(drainBy);
    } finally {
      stopHeartbeat.abort();
      await heartbeatDone;
    }
    // The result of a single-task worker comes first: the orchestrator removes the worker when it
    // accepts that result, so a heartbeat in flight at that moment can see a 404 that is not a loss.
    if (this.finished) {
      if (this.taskError !== undefined) throw this.taskError;
      return; // no deregistration: the orchestrator already removed the worker
    }
    if (this.ended) throw this.endError;
    await this.deregister();
    this.pool.shutdownResult();
  }

  /**
   * Stops the session for a reason the orchestrator imposed: the handlers abort with `cause`,
   * polling stops and the pool rejects with `cause`. Only the first call counts.
   */
  private end(cause: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.endError = cause;
    this.tasksController.abort(cause);
    this.pollController.abort();
  }

  /** The ids of the active tasks and the entries they belong to. */
  private activeSnapshot(): { ids: string[]; entries: Map<string, ActiveTask> } {
    return { ids: [...this.active.keys()], entries: new Map(this.active) };
  }

  /**
   * Marks the task active and returns its handle. A task that timed out can be assigned to this
   * worker again while its first delivery is still held (see `releaseCancelled`). The new delivery
   * replaces the old entry and ends the old one, so the old flow releases its slot instead of
   * waiting for a stop list that will never name it.
   */
  private start(task: Task): ActiveTask {
    const entry = new ActiveTask(this.tasksController.signal);
    if (task.deadline !== undefined) entry.armDeadline(task.deadline);
    this.active.get(task.id)?.stop();
    this.active.set(task.id, entry);
    return entry;
  }

  /** Removes the task from the active set, unless a newer delivery replaced it. */
  private finish(id: string, entry: ActiveTask): void {
    entry.release();
    if (this.active.get(id) === entry) this.active.delete(id);
  }

  /**
   * Cancels the handlers of the tasks the orchestrator no longer assigns to this worker and
   * removes them from the active set. Their results are dropped. It acts only on the deliveries
   * the heartbeat reported (`sent`): a stop list computed before a task was assigned again must
   * not cancel the new delivery.
   */
  private stop(ids: readonly string[], sent: ReadonlyMap<string, ActiveTask>): void {
    for (const id of ids) {
      const entry = this.active.get(id);
      if (entry === undefined || entry !== sent.get(id)) continue;
      entry.stop();
      this.active.delete(id);
    }
  }

  private taskLog(task: Task): Logger {
    const fields: Record<string, unknown> = {
      task_id: task.id,
      task_name: task.name,
      attempt: task.attempt,
    };
    if (task.runId !== undefined) {
      Object.assign(fields, {
        run_id: task.runId,
        namespace: task.namespace,
        pipeline: task.pipeline,
        stage: task.stage,
      });
    }
    return withFields(this.log, fields);
  }

  private async heartbeatLoop(signal: AbortSignal, intervalMs: number): Promise<void> {
    // After a 503 the orchestrator says when to come back; the next beat waits at least that long.
    let wait = intervalMs;
    while (await sleep(wait, signal)) {
      wait = intervalMs;
      const { ids, entries } = this.activeSnapshot();
      try {
        // A 1.0 orchestrator answers 204 with no body: no stop list.
        const response = await this.transport.json<unknown>({
          op: 'worker: heartbeat',
          method: 'POST',
          path: `/v1/workers/${encodeURIComponent(this.id)}/heartbeat`,
          timeoutMs: this.options.requestTimeoutMs,
          json: { activeTaskIds: ids },
          signal,
        });
        this.stop(parseStopTaskIds(response), entries);
      } catch (error) {
        if (isWorkerNotFound(error)) {
          this.end(new SessionLostError());
          return;
        }
        if (isRefused(error)) {
          this.log.error('heartbeat refused; ending the session', { error });
          this.end(error);
          return;
        }
        if (error instanceof UnavailableError && error.status === 503) {
          wait = Math.max(intervalMs, error.retryAfterMs ?? 0);
          continue;
        }
        if (!signal.aborted) this.log.warn('heartbeat failed', { error });
      }
    }
  }

  /** Polls while capacity is free and starts a handler for every task received. */
  private async pollLoop(signal: AbortSignal, timeoutMs: number): Promise<void> {
    while (!signal.aborted) {
      // Holding one slot while polling means the orchestrator is only asked when capacity is free.
      if (!(await this.slots.acquire(signal))) return;

      let tasks: Task[] = [];
      let failure: unknown;
      try {
        const response = await this.transport.json<unknown>({
          op: 'worker: poll',
          method: 'POST',
          path: `/v1/workers/${encodeURIComponent(this.id)}/poll`,
          timeoutMs,
          signal,
        });
        tasks = parseTasks(response, this.id);
      } catch (error) {
        failure = error;
      }

      if (failure !== undefined || tasks.length === 0) {
        this.slots.release();
        if (failure === undefined || signal.aborted) continue;
        if (isWorkerNotFound(failure)) {
          this.end(new SessionLostError());
          return;
        }
        if (isRefused(failure)) {
          this.log.error('poll refused; ending the session', { error: failure });
          this.end(failure);
          return;
        }
        if (failure instanceof UnavailableError && failure.status === 503) {
          // Not an error of the worker: the protocol only asks it to come back later.
          const fallback =
            failure.code === 'shutting_down' ? shuttingDownWaitMs : unavailableWaitMs;
          await sleep(Math.max(pollRetryDelayMs, failure.retryAfterMs ?? fallback), signal);
          continue;
        }
        this.log.warn('poll failed', { error: failure });
        await sleep(pollRetryDelayMs, signal);
        continue;
      }

      tasks.forEach((task, index) => {
        this.taskLog(task).info('task claimed');
        const entry = this.start(task);
        // The poll slot belongs to the first task. The orchestrator assigns within the capacity it
        // counts as free, so a further task normally finds a slot at once. If it does not, the task
        // waits for one in its own flow, active and heartbeated, instead of blocking the poll loop.
        const haveSlot = index === 0 || this.slots.tryAcquire();
        this.track(this.handle(entry, task, haveSlot));
      });
    }
  }

  /** Tracks a task's flow until it settles; nothing may reject unhandled. */
  private track(flow: Promise<void>): void {
    const tracked = flow
      .catch((error: unknown) => {
        this.log.error('task flow failed', { error });
      })
      .finally(() => {
        this.handlers.delete(tracked);
      });
    this.handlers.add(tracked);
  }

  private async handle(entry: ActiveTask, task: Task, haveSlot: boolean): Promise<void> {
    if (!haveSlot && !(await this.acquireSlot(entry, task))) return;
    await this.runTask(entry, task);
  }

  /**
   * Waits for a free slot for a task the orchestrator assigned beyond the capacity the worker
   * had. Reports false, after releasing the task, when the task's signal aborts first.
   */
  private async acquireSlot(entry: ActiveTask, task: Task): Promise<boolean> {
    if (await this.slots.acquire(entry.signal)) return true;
    try {
      await this.releaseCancelled(entry, task);
    } finally {
      this.finish(task.id, entry);
    }
    return false;
  }

  private async runTask(entry: ActiveTask, task: Task): Promise<void> {
    const started = Date.now();
    const { metrics } = this.options;
    metrics?.taskStarted(task.name);
    let status: TaskStatus = 'dropped';
    try {
      let current = task;
      if (task.inputRef !== undefined) {
        let input: unknown;
        try {
          input = await this.fetchInput(entry.signal, task);
        } catch (error) {
          if (entry.signal.aborted) {
            await this.releaseCancelled(entry, task);
            return;
          }
          if (isInputGone(error)) {
            // The orchestrator no longer assigns the task here, or it has failed the task itself.
            this.taskLog(task).info('task released', { reason: 'input_gone' });
            return;
          }
          status = await this.report(task, undefined, toError(error));
          return;
        }
        if (entry.signal.aborted) {
          await this.releaseCancelled(entry, task);
          return;
        }
        current = { ...task, input };
      }

      const { output, error } = await this.invoke(entry, current);
      if (entry.signal.aborted) {
        await this.releaseCancelled(entry, current);
        return;
      }
      status = await this.report(current, output, error);
    } finally {
      this.finish(task.id, entry);
      this.slots.release();
      metrics?.taskFinished(task.name, status, Date.now() - started);
    }
  }

  /**
   * Runs the handler of the task through the interceptors, turning a missing handler and anything
   * thrown anywhere in the chain into an error.
   */
  private async invoke(
    entry: ActiveTask,
    task: Task,
  ): Promise<{ output?: unknown; error?: Error }> {
    const definition = this.pool.runtime.definitions.get(task.name);
    if (definition === undefined) return { error: new Error(`no handler for task ${task.name}`) };
    const ctx: TaskContext = { task, signal: entry.signal, logger: this.taskLog(task) };
    // The first interceptor is the outermost, so wrap from the last.
    let chain = (current: TaskContext): Promise<unknown> =>
      taskStorage.run(current, () => runDefinition(definition, current));
    for (const intercept of [...this.options.interceptors].reverse()) {
      const next = chain;
      chain = async (current) => intercept(current, next);
    }
    try {
      // Interceptors see the original context; the handler sees the one they pass on.
      return { output: await taskStorage.run(ctx, () => chain(ctx)) };
    } catch (error) {
      return { error: toError(error) };
    }
  }

  /**
   * Decides what a task whose signal aborted is owed. Nothing is reported: a task the
   * orchestrator stopped or that was lost no longer expects a result. A task that ran past its
   * deadline is different: the orchestrator times it out itself, and a result would race that with
   * a 409 at best. The task stays active, and keeps its slot, until the stop list names it, so the
   * heartbeats keep saying the delivery was not lost. Without the stop-list feature, or when the
   * session ends first, it is released at once.
   */
  private async releaseCancelled(entry: ActiveTask, task: Task): Promise<void> {
    const cause: unknown = entry.signal.reason;
    if (cause instanceof DeadlineExceededError && this.features.has(FEATURE_STOP_LIST)) {
      await Promise.race([entry.stopped, this.tasksEnded]);
    }
    let reason = 'session_lost';
    if (cause instanceof DeadlineExceededError) reason = 'deadline';
    else if (cause instanceof TaskStoppedError) reason = 'stopped';
    else if (cause instanceof ShutdownError) reason = 'shutdown';
    this.taskLog(task).info('task released', { reason });
  }

  /**
   * Sends the result, retrying network errors and 5xx, and returns the status it reported, or
   * `dropped` when the orchestrator did not take it: a 409 or any other 4xx drops the result.
   */
  private async report(
    task: Task,
    output: unknown,
    handlerError: Error | undefined,
  ): Promise<TaskStatus> {
    const log = this.taskLog(task);
    const signal = this.tasksController.signal;
    const { body: outcome, downgrades } = newResultBody(output, handlerError, {
      resultRetry: this.features.has(FEATURE_RESULT_RETRY),
      stagePause: this.features.has(FEATURE_STAGE_PAUSE),
    });
    for (const downgrade of downgrades) log.warn('outcome downgraded', { ...downgrade });
    let failure = handlerError;
    if (outcome.status === 'failed' && failure === undefined) {
      failure = new Error(outcome.error?.message ?? ''); // the output could not be encoded
    }
    const { body, error: uploadError } = await this.payloadBody(task, outcome);
    if (uploadError !== undefined) failure = uploadError;
    if (body.status === 'failed') {
      await this.onFailure(task, failure ?? new Error(body.error?.message ?? ''));
    }
    const path = `/v1/workers/${encodeURIComponent(this.id)}/tasks/${encodeURIComponent(task.id)}/result`;
    try {
      await retryTransient(signal, this.options.resultRetry, () =>
        this.transport.request({
          op: 'worker: report result',
          method: 'POST',
          path,
          timeoutMs: this.options.requestTimeoutMs,
          body: encodeBody(body),
          contentType: 'application/json',
          signal,
        }),
      );
    } catch (error) {
      const reason = error instanceof ConflictError ? 'result_conflict' : 'result_dropped';
      log.warn('result dropped', { error });
      log.info('task released', { reason });
      return 'dropped';
    }
    log.info('task reported', { status: body.status });
    if (this.options.lifecycle === 'single-task') {
      this.finished = true;
      this.taskError = singleTaskError(body);
      this.pollController.abort();
    }
    return body.status;
  }

  /** Calls the `onFailure` hook for a result about to be sent as failed. */
  private async onFailure(task: Task, error: Error): Promise<void> {
    const hook = this.options.onFailure;
    if (hook === undefined) return;
    try {
      await hook(error, task);
    } catch (hookError) {
      this.taskLog(task).error('failure hook threw', { error: hookError });
    }
  }

  /**
   * Makes the result body fit the orchestrator's cap on request bodies, `maxInlineBytes`. A failed
   * or retry result gets its message shortened. A succeeded result whose body is too large is
   * uploaded through the orchestrator and reported by reference; an orchestrator without payload
   * storage, or one that refuses the upload, fails the task non-retryably. `error` is set when the
   * body was turned into a failure.
   */
  private async payloadBody(
    task: Task,
    body: ResultBody,
  ): Promise<{ body: ResultBody; error?: Error }> {
    if (encodedSize(body) <= this.maxInlineBytes) return { body };
    if (body.status !== 'succeeded') return { body: fitMessage(body, this.maxInlineBytes) };
    const output = body.outputJson ?? 'null';
    const size = Buffer.byteLength(output, 'utf8');
    if (this.maxPayloadBytes === 0) {
      return tooLarge(
        size,
        `the orchestrator's body limit of ${this.maxInlineBytes} bytes, and it stores no payloads`,
      );
    }
    try {
      return { body: { status: 'succeeded', outputRef: await this.putOutput(task, output) } };
    } catch (error) {
      if (error instanceof OrchestratorError && error.status === 413) {
        return tooLarge(size, "the orchestrator's payload limit");
      }
      const failure = toError(error);
      return { body: { status: 'failed', error: { message: messageOf(failure) } }, error: failure };
    }
  }

  /** Uploads an output too large for the result body and returns the reference the orchestrator assigned. */
  private async putOutput(task: Task, output: string): Promise<string> {
    const signal = this.tasksController.signal;
    const path = `/v1/workers/${encodeURIComponent(this.id)}/tasks/${encodeURIComponent(task.id)}/output`;
    const { text } = await retryTransient(signal, this.options.resultRetry, () =>
      this.transport.request({
        op: 'worker: put output',
        method: 'PUT',
        path,
        timeoutMs: this.options.requestTimeoutMs,
        body: output,
        contentType: 'application/json',
        signal,
      }),
    );
    let outputRef: unknown;
    try {
      outputRef = (JSON.parse(text) as { outputRef?: unknown }).outputRef;
    } catch {
      // Reported below as a missing reference.
    }
    if (typeof outputRef !== 'string' || outputRef === '') {
      throw new Error('put output: response has no outputRef');
    }
    return outputRef;
  }

  /** Downloads the input of a task whose input is stored by reference. */
  private async fetchInput(signal: AbortSignal, task: Task): Promise<unknown> {
    const path = `/v1/workers/${encodeURIComponent(this.id)}/tasks/${encodeURIComponent(task.id)}/input`;
    const { text } = await retryTransient(signal, this.options.resultRetry, () =>
      this.transport.request({
        op: 'worker: fetch input',
        method: 'GET',
        path,
        timeoutMs: this.options.requestTimeoutMs,
        signal,
      }),
    );
    try {
      return JSON.parse(text);
    } catch (error) {
      // V8's JSON.parse message quotes the input, so the reported text is fixed.
      throw new NonRetryableError('decode input: the stored input is not valid JSON', {
        cause: error,
      });
    }
  }

  /** Resolves once no handler runs. */
  private async handlersDone(): Promise<void> {
    while (this.handlers.size > 0) {
      await Promise.allSettled([...this.handlers]);
    }
  }

  /**
   * Waits for the running handlers until `drainBy` (undefined waits without limit). After that it
   * aborts them with a `ShutdownError` and gives them a grace period to return; a handler that
   * ignores its signal is abandoned so the worker can still deregister and give its task back.
   */
  private async waitForHandlers(drainBy: number | undefined): Promise<void> {
    const done = this.handlersDone();
    if (drainBy === undefined) {
      await done;
      return;
    }
    if (await raceTimer(done, Math.max(0, drainBy - Date.now()))) return;
    this.log.warn('drain timeout; cancelling handlers', {
      timeout_ms: this.options.drainTimeoutMs,
    });
    this.tasksController.abort(new ShutdownError());
    if (!(await raceTimer(done, cancelGraceMs))) {
      this.log.warn('handlers still running after cancellation', { count: this.active.size });
    }
  }

  /**
   * Starts the shutdown: it tells an orchestrator that offers the drain feature to assign this
   * worker no more tasks. That is best effort; the worker has stopped polling anyway.
   */
  private async drain(): Promise<void> {
    this.log.info('draining', { active_tasks: this.active.size });
    if (!this.features.has(FEATURE_DRAIN)) return;
    try {
      await this.transport.request({
        op: 'worker: drain',
        method: 'POST',
        path: `/v1/workers/${encodeURIComponent(this.id)}/drain`,
        timeoutMs: Math.min(deregisterTimeoutMs, this.options.requestTimeoutMs),
      });
    } catch (error) {
      this.log.warn('drain failed', { error });
    }
  }

  /** Removes the worker. The orchestrator gives the tasks still assigned back to the queue. */
  private async deregister(): Promise<void> {
    try {
      await this.transport.request({
        op: 'worker: deregister',
        method: 'DELETE',
        path: `/v1/workers/${encodeURIComponent(this.id)}`,
        timeoutMs: Math.min(deregisterTimeoutMs, this.options.requestTimeoutMs),
      });
    } catch (error) {
      this.log.warn('deregister failed', { error });
      return;
    }
    this.log.info('deregistered');
  }
}

/**
 * The non-retryable failure for an output the orchestrator cannot take: sending it again
 * produces the same output.
 */
function tooLarge(size: number, limit: string): { body: ResultBody; error: Error } {
  const message = `output of ${size} bytes exceeds ${limit}`;
  return {
    body: { status: 'failed', error: { message }, retryable: false },
    error: new Error(message),
  };
}

/**
 * What `run` rejects with for the result that ended a single-task worker: nothing for success,
 * otherwise a TaskFailedError that is final only for a failure that asked for no retry.
 */
function singleTaskError(body: ResultBody): TaskFailedError | undefined {
  if (body.status === 'succeeded') return undefined;
  return new TaskFailedError(
    body.error?.message ?? '',
    !(body.status === 'failed' && body.retryable === false),
  );
}
