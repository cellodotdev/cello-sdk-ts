// Checks the SDK's pipeline manifests against the Pipeline CRD that cello ships, using a real API
// server with strict field validation (docs/adr/0004-pipeline-manifests.md). scripts/crd-test.sh
// starts the cluster and installs the pinned CRD (cello.version).
import { spawnSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Pipeline, renderPipelines } from '@cellodotdev/cello-sdk/pipeline';

const context = process.env['CRD_TEST_CONTEXT'] ?? '';

beforeAll(() => {
  // A missing cluster fails the suite instead of skipping it, so validation cannot pass unchecked.
  if (context === '') {
    throw new Error('CRD_TEST_CONTEXT is not set; run pnpm test:crd, which starts a kind cluster');
  }
});

function kubectl(args: string[], input?: string) {
  const result = spawnSync('kubectl', ['--context', context, ...args], {
    input,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Sends the manifest the SDK writes through a server-side dry-run create with strict field
 * validation, so the API server rejects unknown fields and fails CEL and schema rules without
 * persisting anything. The namespace is forced to `default`, as the manifest may leave it out.
 */
function createManifest(pipeline: Pipeline) {
  const manifest = renderPipelines([pipeline]);
  return kubectl(
    ['create', '--dry-run=server', '--validate=strict', '-n', 'default', '-f', '-'],
    manifest,
  );
}

/** The stage schema properties of the installed CRD's v1alpha1 version. */
function installedStageProperties(): Record<string, unknown> {
  const { status, stdout, stderr } = kubectl(['get', 'crd', 'pipelines.cello.dev', '-o', 'json']);
  if (status !== 0) throw new Error(`read the installed CRD: ${stderr}`);
  const crd = JSON.parse(stdout) as {
    spec: {
      versions: {
        name: string;
        schema: {
          openAPIV3Schema: {
            properties: {
              spec: { properties: { stages: { items: { properties: Record<string, unknown> } } } };
            };
          };
        };
      }[];
    };
  };
  const version = crd.spec.versions.find((v) => v.name === 'v1alpha1');
  if (version === undefined) throw new Error('the installed CRD has no v1alpha1 version');
  return version.schema.openAPIV3Schema.properties.spec.properties.stages.items.properties;
}

const cases: [name: string, pipeline: Pipeline][] = [
  [
    'every field set',
    {
      name: 'every-field',
      namespace: 'default',
      labels: { team: 'data', yes: 'true' },
      annotations: { owner: 'pipelines@example.com' },
      schedule: '0 */6 * * 1-5',
      suspend: true,
      historyLimit: { succeeded: 0, failed: 3 },
      concurrencyPolicy: 'Allow',
      runTimeout: '2h',
      stages: [
        {
          name: 'fetch',
          image: 'example.com/fetch:1',
          command: ['/bin/fetch', '--verbose'],
          maxParallel: 2,
          timeout: '90s',
        },
        {
          name: 'split',
          image: 'example.com/split:1',
          fanOut: 'PerItem',
          batchSize: 100,
          maxParallel: 4,
          retry: { maxAttempts: 5, backoff: { type: 'Exponential', initial: '1s', max: '1m' } },
          failurePolicy: 'Continue',
          maxFailedPercent: 10,
          rateLimit: { max: 5, period: '1m', pause: { initial: '10s', max: '2m' } },
          timeout: '5m',
        },
        {
          name: 'merge',
          image: 'example.com/merge:1',
          fanOut: 'PerAvailableWorker', // deprecated, but the CRD still accepts it
          failurePolicy: 'FailFast',
          timeout: '1h',
        },
      ],
    },
  ],
  [
    'suspended with history limits',
    {
      name: 'suspended',
      namespace: 'default',
      schedule: '5 4 * * SUN',
      suspend: true,
      historyLimit: { failed: 1 },
      concurrencyPolicy: 'Forbid',
      stages: [{ name: 'only', image: 'example.com/only:1' }],
    },
  ],
  [
    'empty namespace',
    { name: 'no-namespace', stages: [{ name: 'only', image: 'example.com/only:1' }] },
  ],
  [
    'fixed backoff and pause-only rate limit',
    {
      name: 'fixed-backoff',
      namespace: 'default',
      stages: [
        {
          name: 'retry',
          image: 'example.com/retry:1',
          retry: { maxAttempts: 2, backoff: { type: 'Fixed', initial: '5s' } },
          rateLimit: { pause: { initial: '10s', max: '1m' } },
        },
      ],
    },
  ],
  [
    'composite durations',
    {
      name: 'composite-durations',
      namespace: 'default',
      runTimeout: '1h30m',
      stages: [
        {
          name: 'only',
          image: 'example.com/only:1',
          timeout: '2m30s',
          retry: {
            maxAttempts: 2,
            backoff: { type: 'Exponential', initial: '2s', max: '1h' },
          },
        },
      ],
    },
  ],
];

describe('Pipeline CRD', () => {
  it.each(cases)('accepts the manifest of %s under strict validation', (_name, pipeline) => {
    const { status, stderr } = createManifest(pipeline);
    expect(stderr).not.toMatch(/error/i);
    expect(status).toBe(0);
  });

  // Older pinned CRDs lack the stage worker block; this case asserts whichever behaviour the installed CRD defines.
  it('handles the stage worker block as the pinned CRD defines it', () => {
    const pipeline: Pipeline = {
      name: 'worker-block',
      namespace: 'default',
      stages: [
        {
          name: 'enrich',
          image: 'example.com/enrich:1',
          worker: { replicas: { min: 1, max: 5 }, capacity: 4 },
        },
      ],
    };
    const { status, stderr } = createManifest(pipeline);
    if ('worker' in installedStageProperties()) {
      expect(stderr).toBe('');
      expect(status).toBe(0);
      return;
    }
    expect(status).not.toBe(0);
    expect(stderr).toContain('unknown field');
    expect(stderr).toContain('worker');
  });
});
