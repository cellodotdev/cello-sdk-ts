import { Gauge, Registry } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker, defineTask } from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import { startWorker, until, useFakeClock } from '../worker/session.fixture.js';
import { prometheusMetrics } from './index.js';

describe('prometheusMetrics', () => {
  it('counts results by task name and status, times them in seconds and tracks tasks in flight', async () => {
    const registry = new Registry();
    const metrics = prometheusMetrics(registry);

    metrics.taskStarted('extract');
    metrics.taskStarted('extract');
    metrics.taskStarted('load');
    expect(await registry.getSingleMetricAsString('cello_worker_tasks_in_flight')).toContain(
      'cello_worker_tasks_in_flight{task_name="extract"} 2',
    );

    metrics.taskFinished('extract', 'succeeded', 1_500);
    metrics.taskFinished('extract', 'failed', 20);
    metrics.taskFinished('load', 'dropped', 5);

    const results = await registry.getSingleMetricAsString('cello_worker_task_results_total');
    expect(results).toContain(
      '# HELP cello_worker_task_results_total Tasks the worker finished, by task name and status.',
    );
    expect(results).toContain('# TYPE cello_worker_task_results_total counter');
    expect(results).toContain(
      'cello_worker_task_results_total{task_name="extract",status="succeeded"} 1',
    );
    expect(results).toContain(
      'cello_worker_task_results_total{task_name="extract",status="failed"} 1',
    );
    expect(results).toContain(
      'cello_worker_task_results_total{task_name="load",status="dropped"} 1',
    );

    const duration = await registry.getSingleMetricAsString('cello_worker_task_duration_seconds');
    expect(duration).toContain('# TYPE cello_worker_task_duration_seconds histogram');
    expect(duration).toContain(
      'cello_worker_task_duration_seconds_bucket{le="2.5",task_name="extract",status="succeeded"} 1',
    );
    expect(duration).toContain(
      'cello_worker_task_duration_seconds_bucket{le="1",task_name="extract",status="succeeded"} 0',
    );
    expect(duration).toContain(
      'cello_worker_task_duration_seconds_sum{task_name="extract",status="succeeded"} 1.5',
    );
    expect(duration).toContain(
      'cello_worker_task_duration_seconds_count{task_name="extract",status="failed"} 1',
    );

    const inFlight = await registry.getSingleMetricAsString('cello_worker_tasks_in_flight');
    expect(inFlight).toContain('cello_worker_tasks_in_flight{task_name="extract"} 0');
    expect(inFlight).toContain('cello_worker_tasks_in_flight{task_name="load"} 0');
  });

  it('fails with a cello message when a metric is already registered, leaving nothing half registered', () => {
    const registry = new Registry();
    new Gauge({
      name: 'cello_worker_tasks_in_flight',
      help: 'taken',
      registers: [registry],
    });
    expect(() => prometheusMetrics(registry)).toThrow(
      /^cello: prometheus: register: A metric with the name cello_worker_tasks_in_flight has already been registered/,
    );
    expect(
      registry.getMetricsAsArray().map((m) => (m as unknown as { name: string }).name),
    ).toEqual(['cello_worker_tasks_in_flight']);
    expect(() => prometheusMetrics(new Registry())).not.toThrow();
  });

  describe('with a worker', () => {
    beforeEach(useFakeClock);
    afterEach(() => {
      vi.useRealTimers();
    });

    it('records the tasks the worker ran', async () => {
      const registry = new Registry();
      const orchestrator = new FakeOrchestrator();
      orchestrator.enqueue({ name: 'greet' });
      const greet = defineTask({ name: 'greet', handler: () => 'hi' });
      const started = startWorker(
        orchestrator,
        { metrics: prometheusMetrics(registry) },
        (w: Worker) => w.register(greet),
      );
      await until(() => orchestrator.results().length === 1);
      await started.stop();
      expect(await registry.getSingleMetricAsString('cello_worker_task_results_total')).toContain(
        'cello_worker_task_results_total{task_name="greet",status="succeeded"} 1',
      );
    });
  });
});
