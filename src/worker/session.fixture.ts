import { vi } from 'vitest';
import type { Logger } from '../logger.js';
import { silentLogger } from '../logger.js';
import type { FakeOrchestrator } from '../testing/orchestrator.js';
import type { WorkerOptions } from './options.js';
import { Worker } from './worker.js';

/** Fake timers for everything the SDK waits on; call `vi.useRealTimers()` afterwards. */
export function useFakeClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
}

/** Advances fake time, letting every pending promise run in between. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Advances fake time in small steps until `condition` holds. */
export async function until(
  condition: () => boolean,
  { maxMs = 120_000, stepMs = 50 }: { maxMs?: number; stepMs?: number } = {},
): Promise<void> {
  for (let elapsed = 0; !condition(); elapsed += stepMs) {
    if (elapsed >= maxMs) throw new Error(`condition still false after ${maxMs} ms of fake time`);
    await advance(stepMs);
  }
}

export interface StartedWorker {
  worker: Worker;
  /** Settles when `worker.run` does. */
  done: Promise<void>;
  /** Aborts the run signal and waits for `run` to settle. */
  stop(): Promise<void>;
  readonly controller: AbortController;
}

/** Runs a real worker against the fake orchestrator. */
export function startWorker(
  orchestrator: FakeOrchestrator,
  options: WorkerOptions,
  register: (worker: Worker) => void,
): StartedWorker {
  const worker = new Worker({
    baseUrl: orchestrator.url,
    fetch: orchestrator.fetch,
    logger: silentLogger,
    credentials: null, // a test must not pick up the developer's CELLO_TOKEN
    ...options,
  });
  register(worker);
  const controller = new AbortController();
  const done = worker.run(controller.signal);
  done.catch(() => undefined); // the test awaits `done` or `stop()` itself
  return {
    worker,
    done,
    controller,
    stop: async () => {
      controller.abort();
      let settled = false;
      void done
        .catch(() => undefined)
        .then(() => {
          settled = true;
        });
      await until(() => settled);
      await done;
    },
  };
}

export interface LogRecord {
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  fields: Record<string, unknown>;
}

/** A logger that keeps what it is given. */
export function captureLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const at =
    (level: LogRecord['level']) =>
    (msg: string, fields: Record<string, unknown> = {}) => {
      records.push({ level, msg, fields });
    };
  return {
    records,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  };
}

/** The number of requests whose path ends in `suffix`. */
export function countRequests(
  orchestrator: FakeOrchestrator,
  method: string,
  suffix: string,
): number {
  return orchestrator.requests().filter((r) => r.method === method && r.path.endsWith(suffix))
    .length;
}
