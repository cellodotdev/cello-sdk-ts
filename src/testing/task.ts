import type { QueueScope } from '../worker/options.js';

/** A task to queue in a {@link FakeOrchestrator}. Omitted fields get defaults. */
export interface FakeTask {
  /** Default: a generated id. */
  id?: string;
  name: string;
  /** JSON-encoded; default `null`. */
  input?: unknown;
  /** The attempt the first delivery reports. Default 1. */
  attempt?: number;
  /** Default 1. */
  maxAttempts?: number;
  /** The first delivery's deadline; later deliveries get a fresh deadline of the same length. */
  deadline?: Date;
  /** When set, the task is a pipeline task and carries the origin fields. */
  runId?: string;
  namespace?: string;
  pipeline?: string;
  stageIndex?: number;
  batchIndex?: number;
  batchCount?: number;
  traceparent?: string;
  tracestate?: string;
  /** Hand the input out by reference even when it is small. Needs `maxPayloadBytes` above 0. */
  inputByReference?: boolean;
}

/** A result the orchestrator accepted. */
export interface TaskResult {
  workerId: string;
  taskId: string;
  taskName: string;
  status: 'succeeded' | 'failed' | 'retry';
  /** The decoded output of a succeeded result; the stored payload when it went by reference. */
  output?: unknown;
  outputRef?: string;
  error?: string;
  /** `false` only for a failed result that ends the task whatever the retry policy. Default true. */
  retryable: boolean;
  retryAfterSeconds?: number;
  /** `false` when the delivery does not use up an attempt. Default true. */
  countAttempt: boolean;
  pauseStage: boolean;
}

/** A request the orchestrator received. Header names are lower case. */
export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** One accepted `POST /v1/workers`. */
export interface Registration {
  name: string;
  tasks: string[];
  capacity: number;
  lifecycle: string;
  protocolVersions: string[];
  workerId: string;
  /** The queue scope the worker registered with; absent for an unscoped worker. */
  scope?: QueueScope;
}

/** A worker the orchestrator currently knows. */
export interface FakeWorker {
  id: string;
  tasks: string[];
  capacity: number;
  draining: boolean;
  scope?: QueueScope;
}

/** What the orchestrator knows about a queued task. */
export interface FakeTaskInfo {
  name: string;
  state: 'queued' | 'assigned' | 'succeeded' | 'failed' | 'cancelled';
  /** How often the task was handed to a worker. */
  deliveries: number;
  /** Why the task failed without a result of the worker's: `timeout` or `worker lost`; otherwise empty. */
  error: string;
}

export type TaskState = 'queued' | 'assigned' | 'succeeded' | 'failed' | 'cancelled';

/** The orchestrator's record of a task. */
export interface TaskRecord {
  task: FakeTask & { id: string; maxAttempts: number };
  state: TaskState;
  inputText: string;
  inputRef: boolean;
  /** Counted deliveries; a first delivery reports attempt 1. */
  attempt: number;
  /** How often the task was handed to a worker. */
  assignments: number;
  /** What a delivery may take, from the deadline given at enqueue; 0: no timeout. */
  timeoutMs: number;
  deadline?: Date;
  workerId: string;
  assignedAt: number;
  notBefore: number;
  errMessage: string;
}

/** The `AssignedTask` object of a poll response. */
export function assignedTask(record: TaskRecord): Record<string, unknown> {
  const { task } = record;
  const assigned: Record<string, unknown> = {
    id: task.id,
    name: task.name,
    input: record.inputRef ? null : (JSON.parse(record.inputText) as unknown),
    attempt: record.attempt,
    maxAttempts: task.maxAttempts,
    priority: 0,
  };
  if (record.inputRef) assigned['inputRef'] = `tasks/${task.id}/input`;
  if (record.deadline !== undefined) assigned['deadline'] = record.deadline.toISOString();
  if (task.traceparent !== undefined) assigned['traceparent'] = task.traceparent;
  if (task.tracestate !== undefined) assigned['tracestate'] = task.tracestate;
  if (task.runId !== undefined && task.runId !== '') {
    assigned['runId'] = task.runId;
    assigned['namespace'] = task.namespace ?? '';
    assigned['pipeline'] = task.pipeline ?? '';
    assigned['stage'] = task.name;
    assigned['stageIndex'] = task.stageIndex ?? 0;
    assigned['batchIndex'] = task.batchIndex ?? 0;
    assigned['batchCount'] = task.batchCount ?? 0;
  }
  return assigned;
}
