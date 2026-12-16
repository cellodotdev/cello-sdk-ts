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
  [
    'every worker field',
    {
      name: 'every-worker-field',
      namespace: 'default',
      stages: [
        {
          name: 'enrich',
          image: 'example.com/enrich:1',
          worker: {
            mode: 'Deployment',
            replicas: { min: 0, max: 5 },
            capacity: 4,
            env: [
              { name: 'LOG_LEVEL', value: 'info' },
              { name: 'GREETING', value: 'hello $(LOG_LEVEL)' },
              {
                name: 'API_TOKEN',
                valueFrom: { secretKeyRef: { name: 'api-credentials', key: 'token' } },
              },
              {
                name: 'REGION',
                valueFrom: {
                  configMapKeyRef: { name: 'settings', key: 'region', optional: true },
                },
              },
              {
                name: 'POD_NAME',
                valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.name' } },
              },
              {
                name: 'MEMORY_LIMIT_MI',
                valueFrom: {
                  resourceFieldRef: {
                    containerName: 'worker',
                    divisor: '1Mi',
                    resource: 'limits.memory',
                  },
                },
              },
              {
                name: 'CLIENT_CERT',
                valueFrom: {
                  fileKeyRef: {
                    key: 'CERT',
                    optional: false,
                    path: 'certs.env',
                    volumeName: 'certs',
                  },
                },
              },
            ],
            envFrom: [
              { prefix: 'APP_', secretRef: { name: 'app-settings' } },
              { configMapRef: { name: 'app-config', optional: true } },
            ],
            resources: {
              claims: [{ name: 'gpu', request: 'gpu-0' }],
              limits: { cpu: '1', memory: '512Mi' },
              requests: { cpu: '250m', memory: '256Mi' },
            },
            serviceAccountName: 'data-worker',
            imagePullSecrets: [{ name: 'registry-credentials' }],
            nodeSelector: { 'kubernetes.io/os': 'linux' },
            tolerations: [
              {
                effect: 'NoSchedule',
                key: 'dedicated',
                operator: 'Equal',
                tolerationSeconds: 300,
                value: 'data',
              },
            ],
            terminationGracePeriodSeconds: 45,
            podLabels: { team: 'data' },
            podAnnotations: { 'example.com/note': 'hello' },
            podSecurityContext: {
              appArmorProfile: { type: 'RuntimeDefault' },
              fsGroup: 65532,
              fsGroupChangePolicy: 'OnRootMismatch',
              runAsGroup: 65532,
              runAsNonRoot: true,
              runAsUser: 65532,
              seLinuxChangePolicy: 'Recursive',
              seLinuxOptions: {
                level: 's0:c123,c456',
                role: 'object_r',
                type: 'container_t',
                user: 'system_u',
              },
              seccompProfile: { type: 'RuntimeDefault' },
              supplementalGroups: [1000, 2000],
              supplementalGroupsPolicy: 'Merge',
              sysctls: [{ name: 'net.ipv4.ip_local_port_range', value: '32768 60999' }],
              windowsOptions: {
                gmsaCredentialSpecName: 'gmsa',
                hostProcess: false,
                runAsUserName: 'ContainerUser',
              },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              appArmorProfile: { localhostProfile: 'profile', type: 'Localhost' },
              capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] },
              privileged: false,
              procMount: 'Default',
              readOnlyRootFilesystem: true,
              runAsGroup: 65532,
              runAsNonRoot: true,
              runAsUser: 65532,
              seccompProfile: { localhostProfile: 'profiles/worker.json', type: 'Localhost' },
            },
          },
        },
      ],
    },
  ],
  [
    'job mode',
    {
      name: 'job-mode',
      namespace: 'default',
      stages: [
        {
          name: 'shout',
          image: 'example.com/shout:1',
          maxParallel: 2,
          worker: { mode: 'Job', capacity: 1, terminationGracePeriodSeconds: 60 },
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
});
