import { type FakeConfig, type Reply, Routes, defaultFeatures } from './routes.js';
import type {
  FakeTask,
  FakeTaskInfo,
  FakeWorker,
  RecordedRequest,
  Registration,
  TaskResult,
} from './task.js';

/** Options of {@link FakeOrchestrator.failNext}. */
export interface FailNextOptions {
  /** The `Retry-After` header of the answer. Default: 1 for a 429 and for a 503 on a poll, 5 for any other 503, none for other statuses. `null` sends no header. */
  retryAfterSeconds?: number | null;
}

/** Options of a {@link FakeOrchestrator}. */
export interface FakeOrchestratorOptions {
  /** The highest protocol version the orchestrator supports. `null` models one that predates negotiation: no `protocolVersion` and no features. Default `1.1`. */
  protocolVersion?: '1.1' | '1.0' | null;
  /** The features a 1.1 session advertises; an empty list turns them all off. Default: all nine. */
  features?: string[];
  /** Default 1. */
  heartbeatIntervalSeconds?: number;
  /** Default 30. */
  workerTimeoutSeconds?: number;
  /** How long a poll is held. Default 2. */
  pollTimeoutSeconds?: number;
  /** The cap on request bodies. Default 1 MiB. */
  maxInlineBytes?: number;
  /** Payloads by reference need this above 0. Default 0. */
  maxPayloadBytes?: number;
}

function toResponse(reply: Reply): Response {
  const headers = { 'content-type': 'application/json', ...reply.headers };
  if (reply.status === 204) return new Response(null, { status: 204 });
  const text = reply.text ?? JSON.stringify(reply.body ?? null);
  return new Response(text, { status: reply.status, headers });
}

/**
 * An in-memory orchestrator that implements the worker routes of `docs/protocol/worker-v1.md`.
 * Pass {@link FakeOrchestrator.url} and {@link FakeOrchestrator.fetch} to a worker or client.
 * It records the `scope` of a registration but does not filter assignments by it.
 */
export class FakeOrchestrator {
  /** The base URL workers use; it resolves only through {@link FakeOrchestrator.fetch}. */
  readonly url = 'http://orchestrator.test';
  /** A `fetch` that serves requests in memory, without a socket. */
  readonly fetch: typeof fetch;
  private readonly routes: Routes;

  constructor(options: FakeOrchestratorOptions = {}) {
    const config: FakeConfig = {
      features: [...(options.features ?? defaultFeatures)],
      version: options.protocolVersion === undefined ? '1.1' : options.protocolVersion,
      heartbeatIntervalSeconds: options.heartbeatIntervalSeconds ?? 1,
      workerTimeoutSeconds: options.workerTimeoutSeconds ?? 30,
      pollTimeoutSeconds: options.pollTimeoutSeconds ?? 2,
      maxInlineBytes: options.maxInlineBytes ?? 1 << 20,
      maxPayloadBytes: options.maxPayloadBytes ?? 0,
    };
    this.routes = new Routes(config);
    this.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { signal } = request;
      signal.throwIfAborted();
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      const body = await request.text();
      const reply = await this.routes.handle(
        request.method,
        new URL(request.url).pathname,
        headers,
        body,
        signal,
      );
      // A real transport returns the abort reason when the request was cancelled.
      signal.throwIfAborted();
      return toResponse(reply);
    };
  }

  /** Queues a task and returns its id. */
  enqueue(task: FakeTask): string {
    return this.routes.enqueue(task);
  }

  /** Makes the next `n` requests with `method` whose path ends in `pathSuffix` answer `status`, without touching any state. A 429 or 503 carries `Retry-After`; see {@link FailNextOptions}. */
  failNext(
    method: string,
    pathSuffix: string,
    n: number,
    status: number,
    options: FailNextOptions = {},
  ): void {
    this.routes.failNext(method, pathSuffix, n, status, options.retryAfterSeconds);
  }

  /** Every request received, in arrival order, including injected failures. */
  requests(): RecordedRequest[] {
    return this.routes.requests();
  }

  /** Every accepted registration, in order. */
  registrations(): Registration[] {
    return this.routes.registrations();
  }

  /** The results the orchestrator accepted, in order. */
  results(): TaskResult[] {
    return this.routes.results();
  }

  /** Resolves with the results once `n` were accepted; rejects when `signal` aborts first. */
  waitResults(n: number, signal?: AbortSignal): Promise<TaskResult[]> {
    return this.routes.waitResults(n, signal);
  }

  /** What the orchestrator knows about a task, or `undefined` for an unknown id. */
  taskInfo(taskId: string): FakeTaskInfo | undefined {
    return this.routes.taskInfo(taskId);
  }

  /** Resolves on the next change of state (a registration, a claim, a result, …); rejects with the reason when `signal` aborts first. */
  waitChange(signal?: AbortSignal): Promise<void> {
    return this.routes.waitChange(signal);
  }

  /** Makes every known worker id answer 404 `worker_not_found`, as after an orchestrator restart. Their tasks go back to the queue. */
  forgetWorkers(): void {
    this.routes.forgetWorkers();
  }

  /** Ends an assigned task as if its run had been cancelled: the next heartbeat that lists it names it in `stopTaskIds`. */
  stop(taskId: string): void {
    this.routes.stop(taskId);
  }

  /** The workers the orchestrator currently knows. */
  workers(): FakeWorker[] {
    return this.routes.workerList();
  }
}
