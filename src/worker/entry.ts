import { jsonLogger } from '../logger.js';
import { TaskFailedError } from './causes.js';
import type { WorkerOptions } from './options.js';
import { Worker } from './worker.js';

/**
 * A signal that aborts when the process receives SIGTERM or SIGINT, the signals Kubernetes and a
 * terminal send. Pass it to {@link Worker.run}: the worker then drains and returns. Only the first
 * signal is caught, so a second one gets Node's default and ends the process. Call `dispose` to
 * stop listening.
 */
export function shutdownSignal(): {
  signal: AbortSignal;
  /** Stops listening for SIGTERM and SIGINT. */
  dispose: () => void;
} {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  return {
    signal: controller.signal,
    dispose: () => {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    },
  };
}

/** Exit codes of {@link exitCode}, for a supervisor that reads the process status. */
export const ExitCode = {
  /** `run` resolved: the single task succeeded, or the long-running worker shut down. */
  OK: 0,
  /** The single task failed or asked for a retry: the orchestrator may deliver it again. */
  TASK_FAILED: 1,
  /** Anything else: invalid options or registration, a rejected registration, a lost session. */
  ERROR: 2,
  /** The single task failed without retry (`NonRetryableError`): do not run it again. */
  TASK_FAILED_FINAL: 3,
} as const;

/** Maps the rejection of {@link Worker.run} (`undefined` when it resolved) to a process exit status. */
export function exitCode(error: unknown): number {
  if (error === undefined || error === null) return ExitCode.OK;
  if (error instanceof TaskFailedError) {
    return error.retryable ? ExitCode.TASK_FAILED : ExitCode.TASK_FAILED_FINAL;
  }
  return ExitCode.ERROR;
}

/**
 * The whole main function of a worker: builds a {@link Worker} from `options`, lets `register`
 * bind the tasks, runs it until SIGTERM or SIGINT and returns the exit status. A terminal error is
 * logged at error level as `worker stopped`. It never calls `process.exit`:
 * `process.exit(await runWorker(…))` ends the process even when a handler that ignored its
 * signal still holds the event loop.
 *
 * @example
 * ```ts
 * process.exit(await runWorker({}, (worker) => worker.register(greet)));
 * ```
 */
export async function runWorker(
  options: WorkerOptions,
  register: (worker: Worker) => void,
): Promise<number> {
  const logger = options.logger ?? jsonLogger();
  const stopped = (error: unknown): number => {
    logger.error('worker stopped', { error });
    return exitCode(error);
  };
  let worker: Worker;
  try {
    worker = new Worker({ ...options, logger });
    register(worker);
  } catch (error) {
    return stopped(error);
  }
  const { signal, dispose } = shutdownSignal();
  try {
    await worker.run(signal);
    return exitCode(undefined);
  } catch (error) {
    return stopped(error);
  } finally {
    dispose();
  }
}
