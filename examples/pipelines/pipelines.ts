import type { Pipeline } from '@cellodotdev/cello-sdk/pipeline';

/** The pipelines this service deploys. */
export const pipelines: Pipeline[] = [
  {
    name: 'product-discovery',
    namespace: 'default',
    schedule: '*/15 * * * *',
    concurrencyPolicy: 'Forbid',
    runTimeout: '30m',
    stages: [
      {
        name: 'discover',
        image: 'ghcr.io/cellodotdev/product-discovery:0.1.0',
        command: ['/app/discover'],
        timeout: '5m',
      },
      {
        name: 'enrich',
        image: 'ghcr.io/cellodotdev/product-discovery:0.1.0',
        command: ['/app/enrich'],
        fanOut: 'PerItem',
        batchSize: 50,
        retry: {
          maxAttempts: 3,
          backoff: { type: 'Exponential', initial: '10s', max: '2m' },
        },
        timeout: '10m',
        worker: { replicas: { min: 1, max: 5 }, capacity: 4 },
      },
    ],
  },
  {
    name: 'shout',
    namespace: 'default',
    runTimeout: '5m',
    stages: [
      {
        name: 'shout',
        image: 'ghcr.io/cellodotdev/shout:0.1.0',
        command: ['/app/shout'],
        maxParallel: 2,
        timeout: '1m',
        // One pod per task, at most two at a time; the image's worker is examples/single-task.
        worker: { mode: 'Job', capacity: 1 },
      },
    ],
  },
];
