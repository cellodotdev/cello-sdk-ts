import { Transport } from '../transport.js';
import type { TaskDefinition } from './define.js';
import {
  MAX_CAPACITY,
  MAX_REGISTERED_TASKS,
  MIN_CAPACITY,
  type ResolvedOptions,
  type WorkerOptions,
  isCapacity,
  resolveOptions,
} from './options.js';
import { Pool, type Runtime } from './session.js';

/** The task name grammar of the protocol, the same as a stage name. */
const taskNamePattern = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const maxTaskNameLength = 63;

/** Options of {@link Worker.register}. */
export interface RegisterOptions {
  /**
   * Gives the task its own registration: at most this many tasks of this name run at once,
   * however much of the worker's `capacity` is free (1 to 1024). Without it the task shares
   * the worker's `capacity` with the other tasks that have no `concurrency`.
   */
  concurrency?: number;
}

/**
 * Registers with the orchestrator, polls for tasks and runs their handlers. Bind tasks with
 * {@link Worker.register}, then call {@link Worker.run}.
 *
 * @example
 * ```ts
 * const worker = new Worker({ capacity: 4 }).register(greet);
 * await worker.run(shutdownSignal().signal);
 * ```
 */
export class Worker {
  private readonly options: ResolvedOptions;
  private readonly runtime: Runtime;
  private readonly definitions = new Map<string, TaskDefinition<unknown, unknown>>();
  /** Pool size of the task names registered with a `concurrency`. */
  private readonly concurrency = new Map<string, number>();
  private readonly cleanups: (() => void | Promise<void>)[] = [];
  private started = false;

  constructor(options: WorkerOptions = {}) {
    this.options = resolveOptions(options);
    this.runtime = {
      options: this.options,
      transport: new Transport({
        baseUrl: this.options.baseUrl,
        fetch: this.options.fetch,
        credentials: this.options.credentials,
      }),
      definitions: this.definitions,
    };
  }

  /**
   * Binds a task definition to its name. Throws for a name that breaks the task name grammar, a
   * duplicate, a `concurrency` outside 1 to 1024, or a call after {@link Worker.run} started.
   */
  register<In, Out>(definition: TaskDefinition<In, Out>, options: RegisterOptions = {}): this {
    const { name } = definition;
    const fail = (problem: string): never => {
      throw new Error(`worker: register ${JSON.stringify(name)}: ${problem}`);
    };
    if (this.started) throw new Error('worker: register called after run');
    if (name.length > maxTaskNameLength || !taskNamePattern.test(name)) {
      fail(
        `task name must match ${taskNamePattern.source} and have at most ${maxTaskNameLength} characters`,
      );
    }
    if (typeof definition.handler !== 'function') fail('handler is not a function');
    if (this.definitions.has(name)) fail('a handler is already registered for this task name');
    const { concurrency } = options;
    if (concurrency !== undefined && this.options.lifecycle === 'single-task') {
      fail('concurrency does not apply to the single-task lifecycle, which has capacity 1');
    }
    if (concurrency !== undefined && !isCapacity(concurrency)) {
      fail(`concurrency ${concurrency} is not an integer from ${MIN_CAPACITY} to ${MAX_CAPACITY}`);
    }
    this.definitions.set(name, definition as unknown as TaskDefinition<unknown, unknown>);
    if (concurrency !== undefined) this.concurrency.set(name, concurrency);
    return this;
  }

  /**
   * Adds a cleanup that runs once when `run` ends, after every registration has deregistered:
   * close connections and flush buffers here. Cleanups run in the order they were added; one that
   * throws is logged and the next still runs.
   */
  onShutdown(cleanup: () => void | Promise<void>): this {
    this.cleanups.push(cleanup);
    return this;
  }

  /**
   * Serves tasks until `signal` aborts (graceful shutdown, resolves) or a fatal protocol error
   * occurs (rejects). A worker registers again after losing its session. Call it once.
   */
  async run(signal?: AbortSignal): Promise<void> {
    if (this.started) throw new Error('worker: run called twice');
    if (this.definitions.size === 0) throw new Error('worker: no tasks registered');
    this.started = true;

    const pools = this.pools();
    const failed = new AbortController();
    const poolSignal =
      signal === undefined ? failed.signal : AbortSignal.any([signal, failed.signal]);
    const outcomes = await Promise.allSettled(
      pools.map(async (pool) => {
        try {
          await pool.run(poolSignal);
        } catch (error) {
          failed.abort(); // a failed pool brings the others down
          throw error;
        }
      }),
    );
    await this.runCleanups();
    const errors = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason as unknown] : [],
    );
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      const messages = errors.map((error) =>
        error instanceof Error ? error.message : String(error),
      );
      throw new AggregateError(errors, messages.join('; '));
    }
  }

  private async runCleanups(): Promise<void> {
    for (const cleanup of this.cleanups) {
      try {
        await cleanup();
      } catch (error) {
        this.options.logger.error('shutdown hook failed', { error });
      }
    }
  }

  /**
   * Groups the tasks into registrations: one shared by the tasks without a `concurrency`, and one
   * of its own, with that capacity, for every task with one (docs/adr/0002-task-pools.md).
   */
  private pools(): Pool[] {
    const shared: string[] = [];
    const limited: Pool[] = [];
    for (const name of [...this.definitions.keys()].sort()) {
      const concurrency = this.concurrency.get(name);
      if (concurrency === undefined) shared.push(name);
      else limited.push(new Pool(this.runtime, [name], concurrency));
    }
    if (shared.length > MAX_REGISTERED_TASKS) {
      throw new Error(
        `worker: ${shared.length} task names share one registration, at most ${MAX_REGISTERED_TASKS} fit; give some of them a concurrency`,
      );
    }
    if (shared.length === 0) return limited;
    return [new Pool(this.runtime, shared, this.options.capacity), ...limited];
  }
}
