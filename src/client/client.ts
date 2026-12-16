import { sleep } from '../clock.js';
import { type CredentialSource, credentialsFromEnv } from '../credentials.js';
import { UnavailableError } from '../errors.js';
import { isRecord } from '../guards.js';
import { Transport, parseBaseUrl } from '../transport.js';
import type { Lifecycle } from '../worker/options.js';
import { OPERATIONS, type Operation, operationPath } from './operations.js';
import type {
  Acceptance,
  AuditRecord,
  AuditRecordPage,
  CallOptions,
  EnqueueTaskOptions,
  ListAuditRecordsOptions,
  ListQueuesOptions,
  ListRunEventsOptions,
  ListRunTasksOptions,
  ListRunsOptions,
  ListWorkersOptions,
  PipelineDetail,
  PipelineStage,
  PipelineSummary,
  Queue,
  Run,
  RunDetail,
  RunEvent,
  RunEventPage,
  RunEventType,
  RunPage,
  RunStage,
  RunState,
  RunTask,
  RunTaskPage,
  TaskCounts,
  TaskInfo,
  TaskState,
  TriggerOptions,
  WaitOptions,
  WorkerInfo,
} from './types.js';

const defaultTimeoutMs = 10_000;
const defaultIntervalMs = 2_000;

/** Options of a {@link Client}. All are optional when `CELLO_ORCHESTRATOR_URL` is set. */
export interface ClientOptions {
  /** Default: `CELLO_ORCHESTRATOR_URL`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Timeout per call. Default 10000; `Infinity` for none beyond the call's signal. */
  timeoutMs?: number;
  /**
   * Supplies the bearer token sent with every call. Default: `credentialsFromEnv()`, which reads
   * `CELLO_TOKEN_FILE` or `CELLO_TOKEN` and sends nothing when neither is set. `null` sends
   * nothing whatever the environment says.
   */
  credentials?: CredentialSource | null;
}

/**
 * What {@link Client.waitRun} rejects with when it gives up: the timeout elapsed or the signal
 * aborted. `cause` is the abort reason.
 */
export class WaitRunError extends Error {
  /** The last run the wait read, if it read one. */
  readonly lastRun: RunDetail | undefined;

  constructor(message: string, lastRun: RunDetail | undefined, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WaitRunError';
    this.lastRun = lastRun;
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function int(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function date(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function parseRun(json: unknown): Run {
  if (!isRecord(json)) throw new Error('response is not a run');
  const scheduledAt = date(json['scheduledAt']);
  const finishedAt = date(json['finishedAt']);
  const error = str(json['error']);
  return {
    id: str(json['id']),
    namespace: str(json['namespace']),
    pipeline: str(json['pipeline']),
    state: str(json['state']) as RunState,
    stage: str(json['stage']),
    stageIndex: int(json['stageIndex']),
    stageCount: int(json['stageCount']),
    ...(error === '' ? {} : { error }),
    failedTasks: int(json['failedTasks']),
    priority: int(json['priority']),
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    startedAt: date(json['startedAt']) ?? new Date(Number.NaN),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  };
}

function parseCounts(json: unknown): TaskCounts {
  const counts = isRecord(json) ? json : {};
  return {
    queued: int(counts['queued']),
    assigned: int(counts['assigned']),
    succeeded: int(counts['succeeded']),
    failed: int(counts['failed']),
    cancelled: int(counts['cancelled']),
  };
}

function parseStage(json: unknown): RunStage {
  const stage = isRecord(json) ? json : {};
  return {
    index: int(stage['index']),
    name: str(stage['name']),
    total: int(stage['total']),
    tasks: parseCounts(stage['tasks']),
  };
}

function parseRunDetail(json: unknown): RunDetail {
  const stages =
    isRecord(json) && Array.isArray(json['stages']) ? (json['stages'] as unknown[]) : [];
  return { ...parseRun(json), stages: stages.map(parseStage) };
}

function parsePipeline(json: unknown): PipelineSummary {
  const pipeline = isRecord(json) ? json : {};
  return {
    namespace: str(pipeline['namespace']),
    name: str(pipeline['name']),
    generation: int(pipeline['generation']),
    stageCount: int(pipeline['stageCount']),
    observedAt: date(pipeline['observedAt']) ?? new Date(Number.NaN),
  };
}

function list(json: unknown, key: string): unknown[] {
  const value = isRecord(json) ? json[key] : undefined;
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function parseStageSummary(json: unknown): PipelineStage {
  const stage = isRecord(json) ? json : {};
  const command = strings(stage['command']);
  const fanOut = str(stage['fanOut']);
  return {
    name: str(stage['name']),
    image: str(stage['image']),
    ...(Array.isArray(stage['command']) ? { command } : {}),
    ...(fanOut === '' ? {} : { fanOut }),
  };
}

function parseAcceptance(json: unknown): Acceptance {
  const accepted = isRecord(json) ? json : {};
  return {
    status: str(accepted['status']) as Acceptance['status'],
    reason: str(accepted['reason']),
    message: str(accepted['message']),
  };
}

function parsePipelineDetail(json: unknown): PipelineDetail {
  const detail = isRecord(json) ? json : {};
  const schedule = str(detail['schedule']);
  const nextRunAt = date(detail['nextRunAt']);
  return {
    ...parsePipeline(json),
    ...(schedule === '' ? {} : { schedule }),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    suspended: detail['suspended'] === true,
    accepted: parseAcceptance(detail['accepted']),
    stages: list(json, 'stages').map(parseStageSummary),
    recentRuns: list(json, 'recentRuns').map(parseRun),
  };
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function parseQueue(json: unknown): Queue {
  const queue = isRecord(json) ? json : {};
  return {
    taskName: str(queue['taskName']),
    queued: int(queue['queued']),
    assigned: int(queue['assigned']),
    oldestQueuedAgeSeconds: num(queue['oldestQueuedAgeSeconds']),
    workers: int(queue['workers']),
    capacity: int(queue['capacity']),
  };
}

function parseRunEvent(json: unknown): RunEvent {
  const event = isRecord(json) ? json : {};
  return {
    seq: int(event['seq']),
    type: str(event['type']) as RunEventType,
    at: date(event['at']) ?? new Date(Number.NaN),
    detail: isRecord(event['detail']) ? event['detail'] : {},
  };
}

function parseRunEventPage(json: unknown): RunEventPage {
  const nextAfter = isRecord(json) ? json['nextAfter'] : undefined;
  return {
    events: list(json, 'events').map(parseRunEvent),
    ...(typeof nextAfter === 'number' ? { nextAfter } : {}),
  };
}

/** The message of an error object such as `{ message }`; empty when there is none. */
function errorMessage(value: unknown): string {
  return isRecord(value) ? str(value['message']) : '';
}

function parseRunTask(json: unknown): RunTask {
  const task = isRecord(json) ? json : {};
  const workerId = str(task['workerId']);
  const assignedAt = date(task['assignedAt']);
  const finishedAt = date(task['finishedAt']);
  const error = errorMessage(task['error']);
  return {
    id: str(task['id']),
    name: str(task['name']),
    stageIndex: int(task['stageIndex']),
    batchIndex: int(task['batchIndex']),
    state: str(task['state']) as TaskState,
    attempt: int(task['attempt']),
    ...(workerId === '' ? {} : { workerId }),
    ...(assignedAt === undefined ? {} : { assignedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(error === '' ? {} : { error }),
  };
}

function parseRunTaskPage(json: unknown): RunTaskPage {
  const nextCursor = isRecord(json) ? str(json['nextCursor']) : '';
  return {
    tasks: list(json, 'tasks').map(parseRunTask),
    ...(nextCursor === '' ? {} : { nextCursor }),
  };
}

function parseAuditRecord(json: unknown): AuditRecord {
  const record = isRecord(json) ? json : {};
  const namespace = str(record['namespace']);
  const pipeline = str(record['pipeline']);
  const runId = str(record['runId']);
  const workerId = str(record['workerId']);
  return {
    id: int(record['id']),
    at: date(record['at']) ?? new Date(Number.NaN),
    principal: str(record['principal']),
    method: str(record['method']),
    route: str(record['route']),
    status: int(record['status']),
    ...(namespace === '' ? {} : { namespace }),
    ...(pipeline === '' ? {} : { pipeline }),
    ...(runId === '' ? {} : { runId }),
    ...(workerId === '' ? {} : { workerId }),
    sourceAddress: str(record['sourceAddress']),
  };
}

function parseAuditRecordPage(json: unknown): AuditRecordPage {
  const nextCursor = isRecord(json) ? str(json['nextCursor']) : '';
  return {
    records: list(json, 'records').map(parseAuditRecord),
    ...(nextCursor === '' ? {} : { nextCursor }),
  };
}

function parseTaskInfo(json: unknown): TaskInfo {
  if (!isRecord(json)) throw new Error('response is not a task');
  const inputRef = str(json['inputRef']);
  const outputRef = str(json['outputRef']);
  const error = errorMessage(json['error']);
  const workerId = str(json['workerId']);
  const assignedAt = date(json['assignedAt']);
  const finishedAt = date(json['finishedAt']);
  const deadline = date(json['deadline']);
  const runId = str(json['runId']);
  const namespace = str(json['namespace']);
  const pipeline = str(json['pipeline']);
  const stage = str(json['stage']);
  return {
    id: str(json['id']),
    name: str(json['name']),
    state: str(json['state']) as TaskState,
    attempt: int(json['attempt']),
    maxAttempts: int(json['maxAttempts']),
    priority: int(json['priority']),
    createdAt: date(json['createdAt']) ?? new Date(Number.NaN),
    // Only payload readers receive them: a key that is present, `null` included, is the payload.
    ...('input' in json ? { input: json['input'] } : {}),
    ...(inputRef === '' ? {} : { inputRef }),
    ...('output' in json ? { output: json['output'] } : {}),
    ...(outputRef === '' ? {} : { outputRef }),
    ...(error === '' ? {} : { error }),
    ...(workerId === '' ? {} : { workerId }),
    ...(assignedAt === undefined ? {} : { assignedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(deadline === undefined ? {} : { deadline }),
    ...(runId === '' ? {} : { runId }),
    ...(namespace === '' ? {} : { namespace }),
    ...(pipeline === '' ? {} : { pipeline }),
    ...(stage === '' ? {} : { stage }),
    ...(typeof json['stageIndex'] === 'number' ? { stageIndex: json['stageIndex'] } : {}),
    ...(typeof json['batchIndex'] === 'number' ? { batchIndex: json['batchIndex'] } : {}),
    ...(typeof json['batchCount'] === 'number' ? { batchCount: json['batchCount'] } : {}),
  };
}

function parseWorkerInfo(json: unknown): WorkerInfo {
  const worker = isRecord(json) ? json : {};
  const scope = isRecord(worker['scope']) ? worker['scope'] : undefined;
  return {
    id: str(worker['id']),
    name: str(worker['name']),
    tasks: strings(worker['tasks']),
    capacity: int(worker['capacity']),
    activeTasks: int(worker['activeTasks']),
    available: worker['available'] === true,
    draining: worker['draining'] === true,
    lifecycle: str(worker['lifecycle']) as Lifecycle,
    ...(scope === undefined
      ? {}
      : { scope: { namespace: str(scope['namespace']), pipeline: str(scope['pipeline']) } }),
    protocolVersion: str(worker['protocolVersion']),
    registeredAt: date(worker['registeredAt']) ?? new Date(Number.NaN),
    lastSeenAt: date(worker['lastSeenAt']) ?? new Date(Number.NaN),
  };
}

type QueryValue = string | number | boolean | undefined;

/** A string is sent when it is not empty; a number or boolean whenever it is set, so the orchestrator can reject an out-of-range value. */
function queryString(values: Record<string, QueryValue>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || value === '') continue;
    query.set(name, String(value));
  }
  const text = query.toString();
  return text === '' ? '' : `?${text}`;
}

/** The headers of a trigger: a value `fetch` would refuse is reported here, where it is the caller's mistake. */
const headerValueError = /[^\t\x20-\x7e\x80-\xff]/;

/**
 * Calls the orchestrator API. It is safe for concurrent use.
 *
 * @example
 * ```ts
 * const client = new Client();
 * const { run } = await client.triggerRun('default', 'welcome', {
 *   input: { userId },
 *   idempotencyKey: `welcome-${userId}`,
 * });
 * const finished = await client.waitRun(run.id, { timeoutMs: 10 * 60_000 });
 * ```
 */
export class Client {
  private readonly transport: Transport;
  private readonly timeoutMs: number;

  constructor(options: ClientOptions = {}) {
    const raw = options.baseUrl ?? process.env['CELLO_ORCHESTRATOR_URL'] ?? '';
    if (raw === '') throw new Error('client: CELLO_ORCHESTRATOR_URL is not set');
    let baseUrl: string;
    try {
      baseUrl = parseBaseUrl(raw);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`client: orchestrator URL: ${reason}`, { cause: error });
    }
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const credentials =
      options.credentials === null ? undefined : (options.credentials ?? credentialsFromEnv());
    this.transport = new Transport({
      baseUrl,
      fetch: options.fetch ?? globalThis.fetch,
      credentials,
    });
  }

  /**
   * Starts a run of the pipeline `namespace/pipeline` and returns it in state `running`.
   * `created` is `false` when an idempotency or concurrency key matched a run that already exists;
   * that run is returned instead of a new one.
   */
  async triggerRun(
    namespace: string,
    pipeline: string,
    options: TriggerOptions = {},
  ): Promise<{ run: Run; created: boolean }> {
    const operation = OPERATIONS.triggerRun;
    // What is unset is left out: an absent input is null and an absent priority 0 on the orchestrator.
    const body: Record<string, unknown> = {};
    if (options.input !== undefined) body['input'] = options.input;
    if (options.priority !== undefined && options.priority !== 0)
      body['priority'] = options.priority;
    const headers: Record<string, string> = {};
    for (const [name, value] of [
      ['Idempotency-Key', options.idempotencyKey],
      ['Concurrency-Key', options.concurrencyKey],
      ['traceparent', options.traceparent],
      ['tracestate', options.tracestate],
    ] as const) {
      if (!value) continue;
      if (headerValueError.test(value)) {
        throw new Error(`${operation.label}: ${name} is not a valid header value`);
      }
      headers[name] = value;
    }
    const { status, text } = await this.transport.request({
      op: operation.label,
      method: operation.method,
      path: operationPath(operation, { namespace, name: pipeline }),
      timeoutMs: this.timeoutMs,
      headers,
      body: JSON.stringify(body),
      contentType: 'application/json',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { run: this.decode(operation, text, parseRun), created: status === 201 };
  }

  /** Reads a run with its stages. */
  async getRun(runId: string, options: CallOptions = {}): Promise<RunDetail> {
    return this.call(OPERATIONS.getRun, { runId }, '', parseRunDetail, options);
  }

  /**
   * Polls {@link Client.getRun} until the run leaves `running` and returns it. A poll that finds
   * the orchestrator unavailable is retried at the next tick, or after its `Retry-After` when that
   * is later; any other error ends the wait. When `timeoutMs` elapses or the signal aborts first,
   * it rejects with a {@link WaitRunError} that carries the last run it read.
   */
  async waitRun(runId: string, options: WaitOptions = {}): Promise<RunDetail> {
    const intervalMs = options.intervalMs ?? defaultIntervalMs;
    const stop = new AbortController();
    const signal =
      options.signal === undefined ? stop.signal : AbortSignal.any([options.signal, stop.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (options.timeoutMs !== undefined) {
      const { timeoutMs } = options;
      timer = setTimeout(() => {
        timedOut = true;
        stop.abort(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    let last: RunDetail | undefined;
    const gaveUp = (): WaitRunError =>
      new WaitRunError(
        timedOut
          ? `client: wait run: timed out after ${options.timeoutMs}ms`
          : 'client: wait run: aborted',
        last,
        { cause: signal.reason },
      );
    try {
      for (;;) {
        let waitMs = intervalMs;
        try {
          const run = await this.getRun(runId, { signal });
          if (run.state !== 'running') return run;
          last = run;
        } catch (error) {
          if (signal.aborted) throw gaveUp();
          if (!(error instanceof UnavailableError)) throw error;
          waitMs = Math.max(intervalMs, error.retryAfterMs ?? 0);
        }
        if (!(await sleep(waitMs, signal))) throw gaveUp();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ends a running run as cancelled. Cancelling a run that already finished returns it unchanged,
   * so retrying a cancel is safe.
   */
  async cancelRun(runId: string, options: CallOptions = {}): Promise<Run> {
    return this.call(OPERATIONS.cancelRun, { runId }, '', parseRun, options);
  }

  /**
   * Turns a failed run back into `running` from the stage that failed. A run that did not fail
   * is a `ConflictError` with code `run_not_failed`; one whose concurrency key runs elsewhere,
   * `concurrency_key_active`.
   */
  async retryRun(runId: string, options: CallOptions = {}): Promise<Run> {
    return this.call(OPERATIONS.retryRun, { runId }, '', parseRun, options);
  }

  /** Returns one page of runs, newest first. Follow `nextCursor` to read the rest. */
  async listRuns(options: ListRunsOptions = {}): Promise<RunPage> {
    const query = queryString({
      namespace: options.namespace,
      pipeline: options.pipeline,
      state: options.state,
      // RFC 3339 with full precision: a truncated bound would widen the filter.
      startedAfter: options.startedAfter?.toISOString(),
      startedBefore: options.startedBefore?.toISOString(),
      limit: options.limit,
      cursor: options.cursor,
    });
    return this.call(
      OPERATIONS.listRuns,
      {},
      query,
      (json): RunPage => {
        const nextCursor = isRecord(json) ? str(json['nextCursor']) : '';
        return {
          runs: list(json, 'runs').map(parseRun),
          ...(nextCursor === '' ? {} : { nextCursor }),
        };
      },
      options,
    );
  }

  /** Returns the pipelines of `namespace`, or of every namespace when it is absent. */
  async listPipelines(namespace?: string, options: CallOptions = {}): Promise<PipelineSummary[]> {
    return this.call(
      OPERATIONS.listPipelines,
      {},
      queryString({ namespace }),
      (json) => list(json, 'pipelines').map(parsePipeline),
      options,
    );
  }

  /** Reads a pipeline with its stages, schedule, acceptance and newest runs. */
  async getPipeline(
    namespace: string,
    name: string,
    options: CallOptions = {},
  ): Promise<PipelineDetail> {
    return this.call(OPERATIONS.getPipeline, { namespace, name }, '', parsePipelineDetail, options);
  }

  /** Returns the open work and the workers of every task name, ordered by name. */
  async listQueues(options: ListQueuesOptions = {}): Promise<Queue[]> {
    return this.call(
      OPERATIONS.listQueues,
      {},
      queryString({ namespace: options.namespace }),
      (json) => list(json, 'queues').map(parseQueue),
      options,
    );
  }

  /** Returns one page of the events of a run in `seq` order. Continue with `after: nextAfter`. */
  async listRunEvents(runId: string, options: ListRunEventsOptions = {}): Promise<RunEventPage> {
    return this.call(
      OPERATIONS.listRunEvents,
      { runId },
      queryString({ after: options.after, limit: options.limit }),
      parseRunEventPage,
      options,
    );
  }

  /** Returns one page of the tasks of a run, without their inputs and outputs. Follow `nextCursor` to read the rest. */
  async listRunTasks(runId: string, options: ListRunTasksOptions = {}): Promise<RunTaskPage> {
    return this.call(
      OPERATIONS.listRunTasks,
      { runId },
      queryString({
        stageIndex: options.stageIndex,
        state: options.state,
        limit: options.limit,
        cursor: options.cursor,
      }),
      parseRunTaskPage,
      options,
    );
  }

  /** Returns one page of the audit records of mutating calls, newest first. Follow `nextCursor` to read the rest. */
  async listAuditRecords(options: ListAuditRecordsOptions = {}): Promise<AuditRecordPage> {
    return this.call(
      OPERATIONS.listAuditRecords,
      {},
      queryString({ namespace: options.namespace, limit: options.limit, cursor: options.cursor }),
      parseAuditRecordPage,
      options,
    );
  }

  /**
   * Queues a task that belongs to no run. For development only: the orchestrator answers 404
   * `not_found` unless it runs with `DEV_BARE_TASKS=true`, and 403 unless the caller is
   * cluster-wide. Start pipeline runs with {@link Client.triggerRun} instead.
   */
  async enqueueTask(name: string, options: EnqueueTaskOptions = {}): Promise<TaskInfo> {
    const operation = OPERATIONS.enqueueTask;
    const body: Record<string, unknown> = { name };
    if (options.input !== undefined) body['input'] = options.input;
    const { text } = await this.transport.request({
      op: operation.label,
      method: operation.method,
      path: operationPath(operation),
      timeoutMs: this.timeoutMs,
      body: JSON.stringify(body),
      contentType: 'application/json',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return this.decode(operation, text, parseTaskInfo);
  }

  /**
   * Reads a task. `input` and `output` are present only when the caller is on the orchestrator's
   * payload allow list; check with `'input' in task`.
   */
  async getTask(taskId: string, options: CallOptions = {}): Promise<TaskInfo> {
    return this.call(OPERATIONS.getTask, { taskId }, '', parseTaskInfo, options);
  }

  /** Returns the registered workers, oldest registration first. */
  async listWorkers(options: ListWorkersOptions = {}): Promise<WorkerInfo[]> {
    return this.call(
      OPERATIONS.listWorkers,
      {},
      queryString({
        namespace: options.namespace,
        taskName: options.taskName,
        lifecycle: options.lifecycle,
        available: options.available,
      }),
      (json) => list(json, 'workers').map(parseWorkerInfo),
      options,
    );
  }

  /** Sends `operation` without a body and decodes the answer. */
  private async call<T>(
    operation: Operation,
    params: Record<string, string>,
    query: string,
    parse: (json: unknown) => T,
    options: CallOptions,
  ): Promise<T> {
    const { text } = await this.transport.request({
      op: operation.label,
      method: operation.method,
      path: operationPath(operation, params) + query,
      timeoutMs: this.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return this.decode(operation, text, parse);
  }

  /** An unreadable 2xx body is a failure of the orchestrator, like an unreadable connection. */
  private decode<T>(operation: Operation, text: string, parse: (json: unknown) => T): T {
    try {
      return parse(JSON.parse(text));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new UnavailableError(
        `${operation.label}: orchestrator unreachable: read response: ${reason}`,
        0,
        '',
        { cause: error },
      );
    }
  }
}
