// Prometheus metrics for a worker. This entry point is the only place that imports prom-client,
// an optional peer dependency (docs/adr/0003-optional-integrations.md).
import { Counter, Gauge, Histogram, type Registry, register as defaultRegistry } from 'prom-client';
import type { Metrics, TaskStatus } from '../worker/options.js';

/**
 * Metrics for `WorkerOptions.metrics`, registered with `registry` (default: prom-client's
 * global registry):
 *
 * - `cello_worker_task_results_total{task_name,status}`: tasks ended, by reported status
 *   (`succeeded`, `failed`, `retry`) or `dropped`
 * - `cello_worker_task_duration_seconds{task_name,status}`: time from receipt to the end
 * - `cello_worker_tasks_in_flight{task_name}`: tasks received and not yet ended
 *
 * Throws when a metric of the same name is already registered.
 *
 * @example
 * ```ts
 * const worker = new Worker({ metrics: prometheusMetrics() });
 * ```
 */
export function prometheusMetrics(registry: Registry = defaultRegistry): Metrics {
  const registers = [registry];
  const created: string[] = [];
  try {
    const results = new Counter({
      name: 'cello_worker_task_results_total',
      help: 'Tasks the worker finished, by task name and status.',
      labelNames: ['task_name', 'status'],
      registers,
    });
    created.push('cello_worker_task_results_total');
    const duration = new Histogram({
      name: 'cello_worker_task_duration_seconds',
      help: 'Seconds from receiving a task to its end, by task name and status.',
      labelNames: ['task_name', 'status'],
      registers,
    });
    created.push('cello_worker_task_duration_seconds');
    const inFlight = new Gauge({
      name: 'cello_worker_tasks_in_flight',
      help: 'Tasks the worker received and has not finished.',
      labelNames: ['task_name'],
      registers,
    });
    return {
      taskStarted: (taskName: string): void => {
        inFlight.labels(taskName).inc();
      },
      taskFinished: (taskName: string, status: TaskStatus, durationMs: number): void => {
        inFlight.labels(taskName).dec();
        results.labels(taskName, status).inc();
        duration.labels(taskName, status).observe(durationMs / 1000);
      },
    };
  } catch (error) {
    for (const name of created) registry.removeSingleMetric(name); // leave nothing half registered
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cello: prometheus: register: ${reason}`, { cause: error });
  }
}
