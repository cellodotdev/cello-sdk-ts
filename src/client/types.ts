/** The state of a run. A run is `running` until it finishes. */
export type RunState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** One execution of a pipeline, as trigger, cancel and the run list return it. */
export interface Run {
  id: string;
  namespace: string;
  pipeline: string;
  state: RunState;
  /** The name of the stage the run is at. */
  stage: string;
  stageIndex: number;
  stageCount: number;
  /** Present when the run failed: `stage <name>: <message>`. */
  error?: string;
  failedTasks: number;
  priority: number;
  /** The cron time the run was started for; absent when started through the API. */
  scheduledAt?: Date;
  startedAt: Date;
  finishedAt?: Date;
}

/** The number of tasks of a stage in each state. */
export interface TaskCounts {
  queued: number;
  assigned: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

/** One stage of a run and the number of its tasks in each state. */
export interface RunStage {
  index: number;
  name: string;
  total: number;
  tasks: TaskCounts;
}

/** A run with its stages, as `GET /v1/runs/{runId}` returns it. */
export interface RunDetail extends Run {
  stages: RunStage[];
}

/** One page of runs. `nextCursor` is absent on the last page. */
export interface RunPage {
  runs: Run[];
  nextCursor?: string;
}

/** A pipeline as the orchestrator recorded it from its Pipeline resource. */
export interface PipelineSummary {
  namespace: string;
  name: string;
  generation: number;
  stageCount: number;
  observedAt: Date;
}

/** Options every call takes. */
export interface CallOptions {
  /** Aborts the call; the call then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** The input and keys of a new run. */
export interface TriggerOptions extends CallOptions {
  /** JSON-encoded and delivered to the first stage; absent sends no input. */
  input?: unknown;
  /** -100 to 100; 0 or absent means the default priority. */
  priority?: number;
  /** Header `Idempotency-Key`: a repeat returns the run it started. */
  idempotencyKey?: string;
  /** Header `Concurrency-Key`: a trigger while a run with this key runs returns that run. */
  concurrencyKey?: string;
  /** Header `traceparent`, the W3C trace context of the caller. */
  traceparent?: string;
  /** Header `tracestate`, kept with the run when `traceparent` is valid. */
  tracestate?: string;
}

/** Options of {@link Client.waitRun}. */
export interface WaitOptions extends CallOptions {
  /** Between polls. Default 2000. */
  intervalMs?: number;
  /** Gives up after this long; default: never. */
  timeoutMs?: number;
}

/** Filters a page of runs. Filters combine with AND; absent ones are not sent. */
export interface ListRunsOptions extends CallOptions {
  namespace?: string;
  pipeline?: string;
  state?: RunState;
  /** Runs that started at or after this time. */
  startedAfter?: Date;
  /** Runs that started before this time. */
  startedBefore?: Date;
  /** Runs per page, 1 to 200; default: the orchestrator's 50. */
  limit?: number;
  /** `nextCursor` of the previous page, with the same filters. */
  cursor?: string;
}
