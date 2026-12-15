import { isRecord } from '../guards.js';

/** One assignment received from the orchestrator. */
export interface Task {
  readonly id: string;
  readonly name: string;
  /** Counted deliveries so far, 1-based. */
  readonly attempt: number;
  /** The stage's `retry.maxAttempts`; 1 without a retry policy. */
  readonly maxAttempts: number;
  readonly priority: number;
  /** Decoded input; for a task whose input is stored by reference, `null` until the runtime fetched it. */
  readonly input: unknown;
  /** Set when the input is stored by reference; the runtime fetches it before the handler runs. */
  readonly inputRef?: string;
  /** When this delivery times out; absent without a stage timeout. */
  readonly deadline?: Date;
  /** W3C trace context of this delivery; absent for tasks without a trace. */
  readonly traceparent?: string;
  readonly tracestate?: string;
  /** Origin fields, present for tasks of a pipeline run: `runId` is absent for tasks queued directly. Indexes start at 0. */
  readonly runId?: string;
  readonly namespace?: string;
  readonly pipeline?: string;
  readonly stage?: string;
  readonly stageIndex?: number;
  readonly batchIndex?: number;
  /** The number of tasks of the stage. */
  readonly batchCount?: number;
  /** The registration that received the task. */
  readonly workerId: string;
}

/** Parses an `AssignedTask` of a poll response. Throws when a required field is missing. */
export function parseAssignedTask(json: unknown, workerId: string): Task {
  if (!isRecord(json)) throw new Error('worker: poll: task is not an object');
  const { id, name, attempt } = json;
  if (typeof id !== 'string' || id === '') throw new Error('worker: poll: task has no id');
  if (typeof name !== 'string' || name === '') throw new Error('worker: poll: task has no name');
  if (typeof attempt !== 'number' || !Number.isInteger(attempt)) {
    throw new Error('worker: poll: task attempt is not an integer');
  }
  const number = (value: unknown, fallback: number): number =>
    typeof value === 'number' ? value : fallback;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  const deadline = typeof json.deadline === 'string' ? new Date(json.deadline) : undefined;
  const traceparent = text(json.traceparent);
  const tracestate = text(json.tracestate);
  const runId = text(json.runId);
  return {
    id,
    name,
    attempt,
    maxAttempts: number(json.maxAttempts, 1),
    priority: number(json.priority, 0),
    input: json.input ?? null,
    ...(text(json.inputRef) === undefined ? {} : { inputRef: text(json.inputRef) }),
    ...(deadline === undefined || Number.isNaN(deadline.getTime()) ? {} : { deadline }),
    ...(traceparent === undefined ? {} : { traceparent }),
    ...(tracestate === undefined ? {} : { tracestate }),
    ...(runId === undefined
      ? {}
      : {
          runId,
          namespace: text(json.namespace) ?? '',
          pipeline: text(json.pipeline) ?? '',
          stage: text(json.stage) ?? '',
          stageIndex: number(json.stageIndex, 0),
          batchIndex: number(json.batchIndex, 0),
          batchCount: number(json.batchCount, 0),
        }),
    workerId,
  };
}

/** Parses the body of a poll response. */
export function parseTasks(json: unknown, workerId: string): Task[] {
  if (json === undefined) return [];
  if (!isRecord(json) || !Array.isArray(json.tasks)) {
    throw new Error('worker: poll: response has no tasks array');
  }
  return json.tasks.map((item: unknown) => parseAssignedTask(item, workerId));
}
