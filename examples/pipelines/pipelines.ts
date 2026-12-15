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
];
