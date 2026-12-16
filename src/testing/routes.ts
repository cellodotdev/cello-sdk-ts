import { isDnsLabel, isDnsSubdomain } from '../dns.js';
import { isRecord } from '../guards.js';
import type { QueueScope } from '../worker/options.js';
import {
  type FakeTask,
  type FakeTaskInfo,
  type FakeWorker,
  type RecordedRequest,
  type Registration,
  type TaskRecord,
  type TaskResult,
  assignedTask,
} from './task.js';

/** The nine features of protocol 1.1. */
export const defaultFeatures = [
  'stop-list',
  'deadline',
  'result-retry',
  'stage-pause',
  'task-metadata',
  'drain',
  'payload-ref',
  'trace-context',
  'queue-scope',
];

export interface FakeConfig {
  features: string[];
  /** The highest protocol version the orchestrator supports; `null` predates negotiation. */
  version: '1.1' | '1.0' | null;
  heartbeatIntervalSeconds: number;
  workerTimeoutSeconds: number;
  pollTimeoutSeconds: number;
  maxInlineBytes: number;
  maxPayloadBytes: number;
}

export interface Reply {
  status: number;
  /** Encoded as JSON unless `text` is set. */
  body?: unknown;
  text?: string;
  /** Response headers besides `content-type`. */
  headers?: Record<string, string>;
}

interface WorkerState {
  id: string;
  version: '1.0' | '1.1';
  capacity: number;
  tasks: string[];
  single: boolean;
  draining: boolean;
  scope?: QueueScope;
}

interface Failure {
  method: string;
  suffix: string;
  left: number;
  status: number;
  /** `undefined`: the default of the status; `null`: no header. */
  retryAfterSeconds: number | null | undefined;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const taskNamePattern = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

const error = (status: number, code: string, message: string): Reply => ({
  status,
  body: { code, error: message },
});
const invalid = (message: string): Reply => error(400, 'invalid_request', message);
const workerNotFound = (): Reply => error(404, 'worker_not_found', 'worker not found');
const notAssigned = (): Reply =>
  error(409, 'task_not_assigned', 'task is not assigned to this worker');
const noContent: Reply = { status: 204 };

function failureReply(failure: Failure, path: string): Reply {
  const { status } = failure;
  switch (status) {
    case 400:
      return error(400, 'invalid_request', 'invalid request');
    case 401:
      return error(401, 'unauthenticated', 'unauthenticated');
    case 403:
      return error(403, 'forbidden', 'forbidden');
    case 409:
      return notAssigned();
    case 404:
      return path.endsWith('/input')
        ? error(404, 'payload_not_found', 'payload not found')
        : workerNotFound();
    case 413:
      return error(413, 'payload_too_large', 'payload too large');
    case 429:
      return withRetryAfter(error(429, 'rate_limited', 'rate limited'), failure, 1);
    case 503:
      return path.endsWith('/poll')
        ? withRetryAfter(error(503, 'shutting_down', 'shutting down'), failure, 1)
        : withRetryAfter(error(503, 'unavailable', 'unavailable'), failure, 5);
    default:
      return error(status, 'internal', 'internal error');
  }
}

function withRetryAfter(reply: Reply, failure: Failure, defaultSeconds: number): Reply {
  if (failure.retryAfterSeconds === null) return reply;
  const seconds = failure.retryAfterSeconds ?? defaultSeconds;
  return { ...reply, headers: { 'retry-after': String(seconds) } };
}

/** The registration `scope`: absent or null is unscoped; otherwise the field rules of worker-v1.md. */
function parseScope(value: unknown): QueueScope | { problem: string } | undefined {
  if (value === undefined || value === null) return undefined;
  const namespace = isRecord(value) ? value['namespace'] : undefined;
  const pipeline = isRecord(value) ? value['pipeline'] : undefined;
  if (
    typeof namespace !== 'string' ||
    namespace === '' ||
    typeof pipeline !== 'string' ||
    pipeline === ''
  ) {
    return { problem: 'scope needs namespace and pipeline' };
  }
  if (!isDnsLabel(namespace)) return { problem: 'scope.namespace must be a DNS-1123 label' };
  if (!isDnsSubdomain(pipeline)) return { problem: 'scope.pipeline must be a DNS-1123 subdomain' };
  return { namespace, pipeline };
}

function parseJson(text: string): { value: unknown } | { problem: string } {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (cause) {
    return { problem: `decode body: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** A promise that settles when `signal` aborts, and the way to stop listening. */
function abortion(signal: AbortSignal): { promise: Promise<void>; dispose(): void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) resolve();
  const onAbort = () => resolve();
  signal.addEventListener('abort', onAbort, { once: true });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/** The state and the routes of the fake orchestrator: `docs/protocol/worker-v1.md`, in memory. */
export class Routes {
  private readonly config: FakeConfig;
  private seq = 0;
  private readonly waiters = new Set<() => void>();
  private readonly workers = new Map<string, WorkerState>();
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly order: TaskRecord[] = [];
  private readonly registrationLog: Registration[] = [];
  private readonly requestLog: RecordedRequest[] = [];
  private readonly resultLog: TaskResult[] = [];
  private readonly failures: Failure[] = [];
  private readonly payloads = new Map<string, string>();

  constructor(config: FakeConfig) {
    this.config = config;
  }

  // ---- administration -------------------------------------------------------------------

  failNext(
    method: string,
    pathSuffix: string,
    n: number,
    status: number,
    retryAfterSeconds?: number | null,
  ): void {
    this.failures.push({ method, suffix: pathSuffix, left: n, status, retryAfterSeconds });
  }

  requests(): RecordedRequest[] {
    return this.requestLog.map((r) => ({ ...r, headers: { ...r.headers } }));
  }

  registrations(): Registration[] {
    return this.registrationLog.map((r) => ({
      ...r,
      ...(r.scope === undefined ? {} : { scope: { ...r.scope } }),
      tasks: [...r.tasks],
      protocolVersions: [...r.protocolVersions],
    }));
  }

  results(): TaskResult[] {
    return [...this.resultLog];
  }

  workerList(): FakeWorker[] {
    return [...this.workers.values()].map((w) => ({
      id: w.id,
      tasks: [...w.tasks],
      capacity: w.capacity,
      draining: w.draining,
      ...(w.scope === undefined ? {} : { scope: { ...w.scope } }),
    }));
  }

  /** Resolves once `n` results were accepted; rejects when `signal` aborts first. */
  async waitResults(n: number, signal?: AbortSignal): Promise<TaskResult[]> {
    while (this.resultLog.length < n) {
      const woke = Promise.withResolvers<void>();
      this.waiters.add(woke.resolve);
      const aborted = signal === undefined ? undefined : abortion(signal);
      await Promise.race(aborted === undefined ? [woke.promise] : [woke.promise, aborted.promise]);
      this.waiters.delete(woke.resolve);
      aborted?.dispose();
      if (signal?.aborted === true && this.resultLog.length < n) {
        const reason =
          signal.reason instanceof Error ? signal.reason.message : String(signal.reason);
        throw new Error(`testing: waiting for ${n} results: ${reason}`, { cause: signal.reason });
      }
    }
    return this.results();
  }

  taskInfo(taskId: string): FakeTaskInfo | undefined {
    const record = this.tasks.get(taskId);
    if (record === undefined) return undefined;
    return {
      name: record.task.name,
      state: record.state,
      deliveries: record.assignments,
      error: record.errMessage,
    };
  }

  /** Resolves on the next state change; rejects when `signal` aborts first. */
  async waitChange(signal?: AbortSignal): Promise<void> {
    const woke = Promise.withResolvers<void>();
    this.waiters.add(woke.resolve);
    const aborted = signal === undefined ? undefined : abortion(signal);
    try {
      await Promise.race(aborted === undefined ? [woke.promise] : [woke.promise, aborted.promise]);
    } finally {
      this.waiters.delete(woke.resolve);
      aborted?.dispose();
    }
    signal?.throwIfAborted();
  }

  /** Makes every known worker id answer 404 worker_not_found, as after an orchestrator restart. */
  forgetWorkers(): void {
    for (const id of [...this.workers.keys()]) this.removeWorker(id, false);
    this.notify();
  }

  /** Ends an assigned task as if its run had been cancelled. */
  stop(taskId: string): void {
    const record = this.tasks.get(taskId);
    if (record === undefined || (record.state !== 'assigned' && record.state !== 'queued')) return;
    record.state = 'cancelled';
    record.workerId = '';
    this.notify();
  }

  enqueue(task: FakeTask): string {
    let inputText: string;
    try {
      inputText = JSON.stringify(task.input ?? null) ?? 'null';
    } catch (cause) {
      throw new Error(`testing: encode input of task "${task.name}": ${String(cause)}`, { cause });
    }
    const id = task.id ?? this.nextId();
    const maxAttempts = task.maxAttempts ?? 1;
    const record: TaskRecord = {
      task: { ...task, id, maxAttempts },
      state: 'queued',
      inputText,
      inputRef:
        this.config.maxPayloadBytes > 0 &&
        (task.inputByReference === true ||
          Buffer.byteLength(inputText, 'utf8') > this.config.maxInlineBytes),
      // `attempt` counts assignments: an attempt of 3 given by the caller means the third delivery.
      attempt: Math.max((task.attempt ?? 0) - 1, 0),
      assignments: 0,
      timeoutMs: task.deadline === undefined ? 0 : task.deadline.getTime() - Date.now(),
      ...(task.deadline === undefined ? {} : { deadline: task.deadline }),
      workerId: '',
      assignedAt: 0,
      notBefore: 0,
      errMessage: '',
    };
    this.tasks.set(id, record);
    this.order.push(record);
    this.notify();
    return id;
  }

  // ---- requests -------------------------------------------------------------------------

  async handle(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal,
  ): Promise<Reply> {
    this.requestLog.push({ method, path, headers, body });
    const failure = this.injectedFailure(method, path);
    if (failure !== undefined) return failureReply(failure, path);

    let match: RegExpExecArray | null;
    if (method === 'POST' && path === '/v1/workers') return this.register(body);
    if (
      (match = /^\/v1\/workers\/([^/]+)\/(heartbeat|poll|drain)$/.exec(path)) !== null &&
      method === 'POST'
    ) {
      const id = decodeURIComponent(match[1] ?? '');
      switch (match[2]) {
        case 'heartbeat':
          return this.heartbeat(id, body);
        case 'poll':
          return this.poll(id, signal);
        default:
          return this.drain(id);
      }
    }
    if (
      (match = /^\/v1\/workers\/([^/]+)\/tasks\/([^/]+)\/(result|input|output)$/.exec(path)) !==
      null
    ) {
      const id = decodeURIComponent(match[1] ?? '');
      const taskId = decodeURIComponent(match[2] ?? '');
      if (match[3] === 'result' && method === 'POST') return this.result(id, taskId, body);
      if (match[3] === 'input' && method === 'GET') return this.input(id, taskId);
      if (match[3] === 'output' && method === 'PUT') return this.output(id, taskId, body);
    }
    if (method === 'DELETE' && (match = /^\/v1\/workers\/([^/]+)$/.exec(path)) !== null) {
      return this.deregister(decodeURIComponent(match[1] ?? ''));
    }
    return error(404, 'not_found', `no route for ${method} ${path}`);
  }

  /** Consumes one failNext rule that matches and returns it. */
  private injectedFailure(method: string, path: string): Failure | undefined {
    for (const failure of this.failures) {
      if (failure.left > 0 && failure.method === method && path.endsWith(failure.suffix)) {
        failure.left--;
        return failure;
      }
    }
    return undefined;
  }

  /** The orchestrator caps every request body at maxInlineBytes. */
  private tooLarge(body: string): Reply | undefined {
    if (Buffer.byteLength(body, 'utf8') <= this.config.maxInlineBytes) return undefined;
    return error(413, 'payload_too_large', 'request body too large');
  }

  private notify(): void {
    const waiting = [...this.waiters];
    this.waiters.clear();
    for (const wake of waiting) wake();
  }

  private nextId(): string {
    this.seq++;
    return `00000000-0000-4000-8000-${this.seq.toString(16).padStart(12, '0')}`;
  }

  private register(body: string): Reply {
    const large = this.tooLarge(body);
    if (large !== undefined) return large;
    const parsed = parseJson(body);
    if ('problem' in parsed) return invalid(parsed.problem);
    if (!isRecord(parsed.value)) return invalid('decode body: expected an object');
    const req = parsed.value;
    const name = typeof req['name'] === 'string' ? req['name'] : '';
    const tasks = Array.isArray(req['tasks']) ? (req['tasks'] as unknown[]) : [];
    const lifecycle = typeof req['lifecycle'] === 'string' ? req['lifecycle'] : '';
    let capacity = 1;
    if (req['capacity'] !== undefined && req['capacity'] !== null) {
      if (typeof req['capacity'] !== 'number' || !Number.isInteger(req['capacity'])) {
        return invalid('decode body: capacity must be an integer');
      }
      capacity = req['capacity'];
    }
    switch (true) {
      case name === '' || name.length > 253:
        return invalid('name is required, 1 to 253 characters');
      case tasks.length === 0 || tasks.length > 64:
        return invalid('tasks must list 1 to 64 task names');
      case capacity < 1 || capacity > 1024:
        return invalid('capacity must be between 1 and 1024');
      case lifecycle !== '' && lifecycle !== 'long-running' && lifecycle !== 'single-task':
        return invalid('lifecycle must be long-running or single-task');
      case lifecycle === 'single-task' && capacity !== 1:
        return invalid('single-task workers need capacity 1');
    }
    const seen = new Set<string>();
    for (const task of tasks) {
      if (
        typeof task !== 'string' ||
        task.length > 63 ||
        !taskNamePattern.test(task) ||
        seen.has(task)
      ) {
        return invalid('tasks must be unique task names');
      }
      seen.add(task);
    }
    const scope = parseScope(req['scope']);
    if (scope !== undefined && 'problem' in scope) return invalid(scope.problem);
    const offered = this.negotiate(req['protocolVersions']);
    if ('problem' in offered) return invalid(offered.problem);

    const id = this.nextId();
    this.workers.set(id, {
      id,
      version: offered.selected,
      capacity,
      tasks: tasks as string[],
      single: lifecycle === 'single-task',
      draining: false,
      ...(scope === undefined ? {} : { scope }),
    });
    this.registrationLog.push({
      name,
      tasks: [...(tasks as string[])],
      capacity,
      lifecycle: lifecycle === '' ? 'long-running' : lifecycle,
      protocolVersions: offered.listed,
      workerId: id,
      ...(scope === undefined ? {} : { scope: { ...scope } }),
    });
    this.notify();
    const response: Record<string, unknown> = {
      workerId: id,
      heartbeatIntervalSeconds: this.config.heartbeatIntervalSeconds,
      workerTimeoutSeconds: this.config.workerTimeoutSeconds,
      pollTimeoutSeconds: this.config.pollTimeoutSeconds,
      maxInlineBytes: this.config.maxInlineBytes,
      maxPayloadBytes: this.config.maxPayloadBytes,
    };
    if (this.config.version !== null) {
      response['protocolVersion'] = offered.selected;
      response['features'] = offered.selected === '1.1' ? [...this.config.features] : [];
    }
    return { status: 201, body: response };
  }

  /** Picks the highest version both sides speak. An absent or null list means 1.0. */
  private negotiate(
    raw: unknown,
  ): { selected: '1.0' | '1.1'; listed: string[] } | { problem: string } {
    const supported = this.config.version === '1.1' ? ['1.0', '1.1'] : ['1.0'];
    if (raw === undefined || raw === null) return { selected: '1.0', listed: [] };
    if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) {
      return { problem: 'protocolVersions must be an array of strings' };
    }
    const listed = raw;
    let selected = '';
    for (const version of listed) {
      if (supported.includes(version) && version > selected) selected = version;
    }
    if (selected === '') {
      return {
        problem: `protocolVersions offers no supported version (supported: ${supported.join(', ')})`,
      };
    }
    return { selected: selected as '1.0' | '1.1', listed };
  }

  private heartbeat(workerId: string, body: string): Reply {
    const large = this.tooLarge(body);
    if (large !== undefined) return large;
    const worker = this.workers.get(workerId);
    if (worker === undefined) return workerNotFound();
    const parsed = parseJson(body);
    const active =
      'value' in parsed && isRecord(parsed.value) ? parsed.value['activeTaskIds'] : undefined;
    if (!Array.isArray(active)) return invalid('activeTaskIds is required');
    const ids = active as unknown[];
    if (!ids.every((id) => typeof id === 'string' && uuidPattern.test(id))) {
      return invalid('activeTaskIds entries must be UUIDs');
    }
    this.expire();
    const now = Date.now();
    for (const record of this.order) {
      const lost =
        record.state === 'assigned' &&
        record.workerId === worker.id &&
        !ids.includes(record.task.id) &&
        now - record.assignedAt > this.config.workerTimeoutSeconds * 1000;
      if (lost) {
        this.release(record, true);
        this.notify();
      }
    }
    const stop = (ids as string[]).filter((id) => {
      const record = this.tasks.get(id);
      return record === undefined || record.state !== 'assigned' || record.workerId !== worker.id;
    });
    if (worker.version !== '1.1') return noContent;
    return { status: 200, body: { stopTaskIds: stop } };
  }

  /**
   * Assigns the queued tasks the worker may take, oldest first, and returns the earliest time a
   * delayed matching task becomes due (0 when none).
   */
  private claim(worker: WorkerState): { claimed: Record<string, unknown>[]; due: number } {
    let assigned = this.order.filter(
      (t) => t.state === 'assigned' && t.workerId === worker.id,
    ).length;
    const now = Date.now();
    const claimed: Record<string, unknown>[] = [];
    let due = 0;
    for (const record of this.order) {
      if (record.state !== 'queued' || !worker.tasks.includes(record.task.name)) continue;
      if (record.notBefore > now) {
        if (due === 0 || record.notBefore < due) due = record.notBefore;
        continue;
      }
      if (assigned >= worker.capacity) break;
      record.state = 'assigned';
      record.workerId = worker.id;
      record.assignedAt = now;
      if (record.assignments > 0 && record.timeoutMs > 0) {
        record.deadline = new Date(now + record.timeoutMs); // every delivery gets its own deadline
      }
      record.attempt++;
      record.assignments++;
      assigned++;
      claimed.push(assignedTask(record));
      if (record.deadline !== undefined) {
        // Just past the deadline, so that expire sees it as passed.
        const timer = setTimeout(() => this.expire(), record.deadline.getTime() - now + 1);
        timer.unref();
      }
    }
    return { claimed, due };
  }

  private async poll(workerId: string, signal: AbortSignal): Promise<Reply> {
    const hold = Promise.withResolvers<void>();
    const holdTimer = setTimeout(hold.resolve, this.config.pollTimeoutSeconds * 1000);
    const aborted = abortion(signal);
    try {
      for (;;) {
        const worker = this.workers.get(workerId);
        if (worker === undefined) return workerNotFound();
        if (worker.draining) return { status: 200, body: { tasks: [] } };
        const { claimed, due } = this.claim(worker);
        if (claimed.length > 0) return { status: 200, body: { tasks: claimed } };

        const woke = Promise.withResolvers<void>();
        this.waiters.add(woke.resolve);
        const delayed = Promise.withResolvers<void>();
        const dueTimer =
          due === 0 ? undefined : setTimeout(delayed.resolve, Math.max(0, due - Date.now()));
        const event = await Promise.race([
          woke.promise.then(() => 'wake'),
          delayed.promise.then(() => 'due'),
          hold.promise.then(() => 'hold'),
          aborted.promise.then(() => 'abort'),
        ]);
        this.waiters.delete(woke.resolve);
        clearTimeout(dueTimer);
        if (event === 'hold') return { status: 200, body: { tasks: [] } };
        if (event === 'abort') return noContent;
      }
    } finally {
      clearTimeout(holdTimer);
      aborted.dispose();
    }
  }

  private result(workerId: string, taskId: string, body: string): Reply {
    const large = this.tooLarge(body);
    if (large !== undefined) return large;
    this.expire();
    const worker = this.workers.get(workerId);
    if (worker === undefined) return notAssigned();
    const record = this.tasks.get(taskId);
    if (record === undefined || record.state !== 'assigned' || record.workerId !== worker.id) {
      return notAssigned();
    }
    const parsed = parseJson(body);
    if ('problem' in parsed) return invalid(parsed.problem);
    if (!isRecord(parsed.value)) return invalid('decode body: expected an object');
    const validated = this.validResult(record, parsed.value);
    if ('problem' in validated) return invalid(validated.problem);
    const { result } = validated;
    result.workerId = worker.id;
    result.taskId = record.task.id;
    result.taskName = record.task.name;
    this.resultLog.push(result);
    this.settle(record, parsed.value);
    if (worker.single) this.removeWorker(worker.id, false);
    this.notify();
    return noContent;
  }

  /** Applies the field rules of the result route and builds the recorded result. */
  private validResult(
    record: TaskRecord,
    req: Record<string, unknown>,
  ): { result: TaskResult } | { problem: string } {
    const status = typeof req['status'] === 'string' ? req['status'] : '';
    const outputRef = typeof req['outputRef'] === 'string' ? req['outputRef'] : '';
    const message =
      isRecord(req['error']) && typeof req['error']['message'] === 'string'
        ? req['error']['message']
        : '';
    const retryAfter = req['retryAfterSeconds'];
    const result: TaskResult = {
      workerId: '',
      taskId: '',
      taskName: '',
      status: status as TaskResult['status'],
      retryable: optionalBoolean(req['retryable']) ?? true,
      countAttempt: optionalBoolean(req['countAttempt']) ?? true,
      pauseStage: optionalBoolean(req['pauseStage']) ?? false,
    };
    if ('output' in req) result.output = req['output'];
    if (outputRef !== '') result.outputRef = outputRef;
    if (message !== '') result.error = message;
    if (typeof retryAfter === 'number') result.retryAfterSeconds = retryAfter;
    if (outputRef !== '') {
      if (outputRef !== `tasks/${record.task.id}/output`) {
        return { problem: 'outputRef does not belong to this task' };
      }
      if ('output' in req) return { problem: 'output and outputRef are mutually exclusive' };
      const stored = this.payloads.get(outputRef);
      if (stored !== undefined) result.output = JSON.parse(stored) as unknown;
    }
    switch (status) {
      case 'succeeded':
        if (!('output' in result)) result.output = null;
        break;
      case 'failed':
        if (message === '') return { problem: 'failed requires error.message' };
        break;
      case 'retry':
        if (typeof retryAfter === 'number' && (retryAfter < 0 || retryAfter > 86400)) {
          return { problem: 'retryAfterSeconds must be between 0 and 86400' };
        }
        if (message === '') result.error = 'retry requested';
        break;
      default:
        return { problem: 'status must be succeeded, failed or retry' };
    }
    return { result };
  }

  /** Moves the task to the state its accepted result implies. */
  private settle(record: TaskRecord, req: Record<string, unknown>): void {
    record.workerId = '';
    const requeue = (afterSeconds: number): void => {
      record.state = 'queued';
      record.notBefore = Date.now() + afterSeconds * 1000;
    };
    const message =
      isRecord(req['error']) && typeof req['error']['message'] === 'string'
        ? req['error']['message']
        : '';
    switch (req['status']) {
      case 'succeeded':
        record.state = 'succeeded';
        break;
      case 'failed': {
        const retryable = optionalBoolean(req['retryable']) ?? true;
        if (retryable && record.attempt < record.task.maxAttempts) {
          requeue(0);
          return;
        }
        record.state = 'failed';
        record.errMessage = message;
        break;
      }
      case 'retry': {
        const after = typeof req['retryAfterSeconds'] === 'number' ? req['retryAfterSeconds'] : 0;
        const counted = optionalBoolean(req['countAttempt']) ?? true;
        if (!counted) {
          record.attempt--;
          requeue(after);
        } else if (record.attempt < record.task.maxAttempts) {
          requeue(after);
        } else {
          record.state = 'failed';
          record.errMessage = message;
        }
        break;
      }
    }
  }

  private drain(workerId: string): Reply {
    const worker = this.workers.get(workerId);
    if (worker === undefined) return workerNotFound();
    worker.draining = true;
    this.notify();
    return noContent;
  }

  /** The task when it is assigned to the worker; otherwise the error reply. */
  private assignedTo(workerId: string, taskId: string): TaskRecord | Reply {
    const worker = this.workers.get(workerId);
    if (worker === undefined) return workerNotFound();
    const record = this.tasks.get(taskId);
    if (record === undefined || record.state !== 'assigned' || record.workerId !== worker.id) {
      return notAssigned();
    }
    return record;
  }

  private input(workerId: string, taskId: string): Reply {
    const record = this.assignedTo(workerId, taskId);
    if ('status' in record) return record;
    if (!record.inputRef) {
      return error(404, 'payload_not_found', 'task input is not stored by reference');
    }
    return { status: 200, text: record.inputText };
  }

  private output(workerId: string, taskId: string, body: string): Reply {
    const record = this.assignedTo(workerId, taskId);
    if ('status' in record) return record;
    const size = Buffer.byteLength(body, 'utf8');
    if (this.config.maxPayloadBytes === 0 || size > this.config.maxPayloadBytes) {
      return error(413, 'payload_too_large', 'output too large');
    }
    const ref = `tasks/${record.task.id}/output`;
    this.payloads.set(ref, body);
    return { status: 201, body: { outputRef: ref } };
  }

  private deregister(workerId: string): Reply {
    if (this.workers.has(workerId)) {
      this.removeWorker(workerId, false);
      this.notify();
    }
    return noContent;
  }

  /** Forgets a worker and puts its assigned tasks back in the queue. */
  private removeWorker(id: string, countDelivery: boolean): void {
    this.workers.delete(id);
    for (const record of this.order) {
      if (record.state === 'assigned' && record.workerId === id)
        this.release(record, countDelivery);
    }
  }

  /**
   * Returns an assigned task to the queue. A counted release (a lost delivery) fails a task that
   * used all its attempts; an uncounted one (a deliberate deregistration) gives the attempt back.
   */
  private release(record: TaskRecord, counted: boolean): void {
    record.workerId = '';
    if (!counted) {
      record.attempt--;
      record.state = 'queued';
      return;
    }
    if (record.attempt >= Math.max(record.task.maxAttempts, 3)) {
      record.state = 'failed';
      record.errMessage = 'worker lost';
      return;
    }
    record.state = 'queued';
  }

  /**
   * Fails the assigned tasks whose deadline passed, as a retryable failure with message timeout.
   * A timer runs it at each deadline and it runs again when a heartbeat or a result arrives.
   */
  private expire(): void {
    const now = Date.now();
    for (const record of this.order) {
      if (
        record.state === 'assigned' &&
        record.deadline !== undefined &&
        now > record.deadline.getTime()
      ) {
        record.errMessage = 'timeout';
        this.settle(record, { status: 'failed', error: { message: 'timeout' } });
        this.notify();
      }
    }
  }
}
