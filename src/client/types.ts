import type { Lifecycle, QueueScope } from '../worker/options.js';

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

/** The state of a task. */
export type TaskState = 'queued' | 'assigned' | 'succeeded' | 'failed' | 'cancelled';

/** What happened to a run. */
export type RunEventType =
  | 'run_started'
  | 'stage_queued'
  | 'task_assigned'
  | 'task_released'
  | 'task_retried'
  | 'task_failed'
  | 'run_finished'
  | 'run_retried';

/** One stage of a pipeline as the orchestrator recorded it. */
export interface PipelineStage {
  name: string;
  image: string;
  /** Overrides the image entrypoint; absent when not set. */
  command?: string[];
  /** `PerItem` or `PerAvailableWorker`; absent when the stage does not fan out. */
  fanOut?: string;
}

/** The `Accepted` condition of the Pipeline resource as the orchestrator last reported it. */
export interface Acceptance {
  status: 'True' | 'False' | 'Unknown';
  /** `Recorded`, `InvalidSchedule` or `NotReconciled`. */
  reason: string;
  message: string;
}

/** A pipeline with its stages, schedule and newest runs, as `GET /v1/pipelines/{namespace}/{name}` returns it. */
export interface PipelineDetail extends PipelineSummary {
  /** Cron expression in UTC; absent for a pipeline that only runs on request. */
  schedule?: string;
  /** When the schedule starts the next run; absent without a valid schedule and while suspended. */
  nextRunAt?: Date;
  suspended: boolean;
  accepted: Acceptance;
  stages: PipelineStage[];
  /** The newest runs, newest first. */
  recentRuns: Run[];
}

/** The open work of one task name and the workers that serve it. */
export interface Queue {
  taskName: string;
  queued: number;
  assigned: number;
  /** Age of the oldest queued task that is claimable now; 0 when none is. */
  oldestQueuedAgeSeconds: number;
  workers: number;
  /** The sum of the capacity of those workers. */
  capacity: number;
}

/** One event in the history of a run. */
export interface RunEvent {
  /** Orders the events of a run. */
  seq: number;
  type: RunEventType;
  at: Date;
  /** Depends on `type`; it never contains task inputs or outputs. */
  detail: Record<string, unknown>;
}

/** One page of run events. `nextAfter` is the `seq` to continue from, present only when more exist. */
export interface RunEventPage {
  events: RunEvent[];
  nextAfter?: number;
}

/** A task of a run, without its input and output. */
export interface RunTask {
  id: string;
  /** Equals the stage name. */
  name: string;
  stageIndex: number;
  batchIndex: number;
  state: TaskState;
  /** Counted deliveries so far. */
  attempt: number;
  workerId?: string;
  assignedAt?: Date;
  finishedAt?: Date;
  /** The `error.message` the worker reported. */
  error?: string;
}

/** One page of the tasks of a run. `nextCursor` is absent on the last page. */
export interface RunTaskPage {
  tasks: RunTask[];
  nextCursor?: string;
}

/** The audit record of one mutating API call. */
export interface AuditRecord {
  id: number;
  at: Date;
  /** The caller's Kubernetes username. */
  principal: string;
  method: string;
  /** The route's path pattern. */
  route: string;
  /** The HTTP status the call was answered with. */
  status: number;
  namespace?: string;
  pipeline?: string;
  runId?: string;
  workerId?: string;
  sourceAddress: string;
}

/** One page of audit records, newest first. `nextCursor` is absent on the last page. */
export interface AuditRecordPage {
  records: AuditRecord[];
  nextCursor?: string;
}

/** A task as `POST /v1/tasks` and `GET /v1/tasks/{taskId}` return it. */
export interface TaskInfo {
  id: string;
  name: string;
  state: TaskState;
  attempt: number;
  maxAttempts: number;
  priority: number;
  createdAt: Date;
  /**
   * The input, set exactly when the answer has it (`null` included): only callers on the
   * orchestrator's payload allow list receive it.
   */
  input?: unknown;
  /** Set when the input was passed by reference; `input` is then `null`. */
  inputRef?: string;
  /** Set exactly when the answer has it, once the task succeeded; payload readers only. */
  output?: unknown;
  outputRef?: string;
  /** The `error.message` the worker reported. */
  error?: string;
  workerId?: string;
  assignedAt?: Date;
  finishedAt?: Date;
  /** Present while assigned when the stage has a timeout. */
  deadline?: Date;
  runId?: string;
  namespace?: string;
  pipeline?: string;
  stage?: string;
  stageIndex?: number;
  batchIndex?: number;
  batchCount?: number;
}

/** A worker registered with the orchestrator, as `GET /v1/workers` returns it. */
export interface WorkerInfo {
  id: string;
  name: string;
  tasks: string[];
  capacity: number;
  activeTasks: number;
  /** Not draining and `activeTasks` below `capacity`. */
  available: boolean;
  draining: boolean;
  lifecycle: Lifecycle;
  /** The pipeline the worker was registered for; absent when it is not scoped. */
  scope?: QueueScope;
  /** The protocol version negotiated at registration. */
  protocolVersion: string;
  registeredAt: Date;
  lastSeenAt: Date;
}

/** Filters the queues. */
export interface ListQueuesOptions extends CallOptions {
  /** Only the tasks of this namespace and the workers scoped to it. */
  namespace?: string;
}

/** Pages through the events of a run. */
export interface ListRunEventsOptions extends CallOptions {
  /** Only events with a greater `seq`: the `nextAfter` of the previous page. */
  after?: number;
  /** Events per page, 1 to 500; default: the orchestrator's 100. */
  limit?: number;
}

/** Filters a page of the tasks of a run. Filters combine with AND; absent ones are not sent. */
export interface ListRunTasksOptions extends CallOptions {
  stageIndex?: number;
  state?: TaskState;
  /** Tasks per page, 1 to 500; default: the orchestrator's 100. */
  limit?: number;
  /** `nextCursor` of the previous page, with the same filters. */
  cursor?: string;
}

/** Filters a page of audit records. */
export interface ListAuditRecordsOptions extends CallOptions {
  namespace?: string;
  /** Records per page, 1 to 200; default: the orchestrator's 50. */
  limit?: number;
  /** `nextCursor` of the previous page, with the same filters. */
  cursor?: string;
}

/** The input of a bare task. */
export interface EnqueueTaskOptions extends CallOptions {
  /** JSON-encoded; absent is stored as null. */
  input?: unknown;
}

/** Filters the workers. Filters combine with AND; absent ones are not sent. */
export interface ListWorkersOptions extends CallOptions {
  /** Only workers scoped to this namespace. */
  namespace?: string;
  /** Only workers that serve this task name. */
  taskName?: string;
  lifecycle?: Lifecycle;
  /** `true`: only workers that are not draining and have free capacity; `false`: only the others. */
  available?: boolean;
}
