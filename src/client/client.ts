import { sleep } from '../clock.js';
import { type CredentialSource, credentialsFromEnv } from '../credentials.js';
import { UnavailableError } from '../errors.js';
import { isRecord } from '../guards.js';
import { Transport, parseBaseUrl } from '../transport.js';
import type {
  CallOptions,
  ListRunsOptions,
  PipelineSummary,
  Run,
  RunDetail,
  RunPage,
  RunStage,
  RunState,
  TaskCounts,
  TriggerOptions,
  WaitOptions,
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

/** Escapes both segments so that a name cannot address another route. */
function pipelinePath(namespace: string, name: string): string {
  return `/v1/pipelines/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
}

function runPath(runId: string): string {
  return `/v1/runs/${encodeURIComponent(runId)}`;
}

function queryString(params: URLSearchParams): string {
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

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
    // What is unset is left out: an absent input is null and an absent priority 0 on the orchestrator.
    const body: Record<string, unknown> = {};
    if (options.input !== undefined) body['input'] = options.input;
    if (options.priority !== undefined && options.priority !== 0)
      body['priority'] = options.priority;
    const headers: Record<string, string> = {};
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    if (options.concurrencyKey) headers['Concurrency-Key'] = options.concurrencyKey;
    if (options.traceparent) headers['traceparent'] = options.traceparent;
    if (options.tracestate) headers['tracestate'] = options.tracestate;
    const { status, text } = await this.transport.request({
      op: 'client: trigger run',
      method: 'POST',
      path: `${pipelinePath(namespace, pipeline)}/runs`,
      timeoutMs: this.timeoutMs,
      headers,
      body: JSON.stringify(body),
      contentType: 'application/json',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { run: this.decode('client: trigger run', text, parseRun), created: status === 201 };
  }

  /** Reads a run with its stages. */
  async getRun(runId: string, options: CallOptions = {}): Promise<RunDetail> {
    return this.get('client: get run', runPath(runId), parseRunDetail, options);
  }

  /**
   * Polls {@link Client.getRun} until the run leaves `running` and returns it. A poll that finds
   * the orchestrator unavailable is retried at the next tick; any other error ends the wait. When
   * `timeoutMs` elapses or the signal aborts first, it rejects with a {@link WaitRunError}
   * that carries the last run it read.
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
    const { text } = await this.transport.request({
      op: 'client: cancel run',
      method: 'POST',
      path: `${runPath(runId)}/cancel`,
      timeoutMs: this.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return this.decode('client: cancel run', text, parseRun);
  }

  /** Returns one page of runs, newest first. Follow `nextCursor` to read the rest. */
  async listRuns(options: ListRunsOptions = {}): Promise<RunPage> {
    const query = new URLSearchParams();
    if (options.namespace) query.set('namespace', options.namespace);
    if (options.pipeline) query.set('pipeline', options.pipeline);
    if (options.state) query.set('state', options.state);
    // RFC 3339 with full precision: a truncated bound would widen the filter.
    if (options.startedAfter) query.set('startedAfter', options.startedAfter.toISOString());
    if (options.startedBefore) query.set('startedBefore', options.startedBefore.toISOString());
    // Sent whenever set, so an out-of-range value reaches the orchestrator and is rejected there.
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    return this.get(
      'client: list runs',
      `/v1/runs${queryString(query)}`,
      (json): RunPage => {
        const page = isRecord(json) ? json : {};
        const runs = Array.isArray(page['runs']) ? (page['runs'] as unknown[]) : [];
        const nextCursor = str(page['nextCursor']);
        return { runs: runs.map(parseRun), ...(nextCursor === '' ? {} : { nextCursor }) };
      },
      options,
    );
  }

  /** Returns the pipelines of `namespace`, or of every namespace when it is absent. */
  async listPipelines(namespace?: string, options: CallOptions = {}): Promise<PipelineSummary[]> {
    const query = new URLSearchParams();
    if (namespace) query.set('namespace', namespace);
    return this.get(
      'client: list pipelines',
      `/v1/pipelines${queryString(query)}`,
      (json) => {
        const list =
          isRecord(json) && Array.isArray(json['pipelines'])
            ? (json['pipelines'] as unknown[])
            : [];
        return list.map(parsePipeline);
      },
      options,
    );
  }

  private async get<T>(
    op: string,
    path: string,
    parse: (json: unknown) => T,
    options: CallOptions,
  ): Promise<T> {
    const { text } = await this.transport.request({
      op,
      method: 'GET',
      path,
      timeoutMs: this.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return this.decode(op, text, parse);
  }

  /** An unreadable 2xx body is a failure of the orchestrator, like an unreadable connection. */
  private decode<T>(op: string, text: string, parse: (json: unknown) => T): T {
    try {
      return parse(JSON.parse(text));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new UnavailableError(
        `${op}: orchestrator unreachable: read response: ${reason}`,
        0,
        '',
        {
          cause: error,
        },
      );
    }
  }
}
