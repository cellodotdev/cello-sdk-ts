import { describe, expect, it } from 'vitest';
import type { Pipeline, Stage, StageWorker } from './types.js';
import { pipelineWarnings, validatePipeline } from './validate.js';

const validBase = (): Pipeline => ({
  name: 'demo',
  namespace: 'default',
  stages: [{ name: 'fetch', image: 'example.com/fetch:1' }],
});

/** An edit that appends a stage to the base pipeline. */
const withStage =
  (stage: Stage) =>
  (p: Pipeline): void => {
    p.stages.push(stage);
  };

const first = (p: Pipeline): Stage => p.stages[0] as Stage;

const deployment: StageWorker = { replicas: { min: 1, max: 2 } };

describe('validatePipeline', () => {
  const cases: [name: string, edit: (p: Pipeline) => void, want?: string][] = [
    ['valid base', () => undefined],
    ['name required', (p) => (p.name = ''), 'metadata.name'],
    ['name not a subdomain', (p) => (p.name = 'Demo_1'), 'metadata.name'],
    ['subdomain name is valid', (p) => (p.name = 'a.b-c.d')],
    ['name too long', (p) => (p.name = 'a'.repeat(254)), 'metadata.name'],
    ['namespace not a label', (p) => (p.namespace = 'a.b'), 'metadata.namespace'],
    ['namespace empty is allowed', (p) => (p.namespace = '')],
    ['namespace absent is allowed', (p) => delete p.namespace],
    ['schedule with four fields', (p) => (p.schedule = '*/3 * * *'), 'spec.schedule'],
    ['schedule valid', (p) => (p.schedule = '0 */6 * * 1-5')],
    [
      'concurrency policy unknown',
      (p) => ((p as { concurrencyPolicy: string }).concurrencyPolicy = 'Replace'),
      'spec.concurrencyPolicy',
    ],
    ['concurrency policy valid', (p) => (p.concurrencyPolicy = 'Allow')],
    [
      'run timeout below one second',
      (p) => (p.runTimeout = '500ms'),
      'spec.runTimeout: must be at least 1s, is 500ms',
    ],
    [
      'run timeout not a duration',
      (p) => (p.runTimeout = 'soon'),
      'spec.runTimeout: "soon" is not a duration such as "30s", "5m" or "1h30m"',
    ],
    [
      'run timeout too long',
      (p) => (p.runTimeout = `${'1h'.repeat(17)}`),
      'spec.runTimeout: is 34 characters; the limit is 32',
    ],
    ['history limit empty', (p) => (p.historyLimit = {}), 'spec.historyLimit: sets neither'],
    [
      'history limit negative',
      (p) => (p.historyLimit = { failed: -1 }),
      'spec.historyLimit.failed: must be 0 or more, is -1',
    ],
    [
      'history limit fractional',
      (p) => (p.historyLimit = { failed: 1.5 }),
      'spec.historyLimit.failed: must be an integer, is 1.5',
    ],
    ['history limit zero is allowed', (p) => (p.historyLimit = { succeeded: 0 })],
    ['no stages', (p) => (p.stages = []), 'spec.stages: needs 1 to 64 stages, has 0'],
    [
      'too many stages',
      (p) => (p.stages = Array.from({ length: 65 }, (_, i) => ({ name: `s${i}`, image: 'x' }))),
      'needs 1 to 64 stages, has 65',
    ],
    ['duplicate stage names', withStage({ name: 'fetch', image: 'x' }), 'duplicates stage "fetch"'],
    ['first stage fans out', (p) => (first(p).fanOut = 'PerItem'), 'first stage cannot fan out'],
    ['stage name not a task name', (p) => (first(p).name = 'Fetch'), 'spec.stages[0].name'],
    ['stage image required', (p) => (first(p).image = ''), 'spec.stages[0].image: is required'],
    [
      'max parallel zero',
      (p) => (first(p).maxParallel = 0),
      'spec.stages[0].maxParallel: must be 1 or more, is 0',
    ],
    ['max parallel negative', (p) => (first(p).maxParallel = -1), 'maxParallel'],
    ['max parallel valid', (p) => (first(p).maxParallel = 3)],
    [
      'fan out unknown',
      withStage({ name: 'split', image: 'x', fanOut: 'Bogus' as 'PerItem' }),
      'spec.stages[1].fanOut: "Bogus" is not PerItem or PerAvailableWorker',
    ],
    [
      'per available worker is valid',
      withStage({ name: 'split', image: 'x', fanOut: 'PerAvailableWorker' }),
    ],
    [
      'batch size needs per item',
      withStage({ name: 'split', image: 'x', batchSize: 10, fanOut: 'PerAvailableWorker' }),
      'batchSize: is only allowed with fanOut PerItem',
    ],
    [
      'batch size above maximum',
      withStage({ name: 'split', image: 'x', batchSize: 10001, fanOut: 'PerItem' }),
      'batchSize: must be 1 to 10000',
    ],
    [
      'batch size zero',
      withStage({ name: 'split', image: 'x', batchSize: 0, fanOut: 'PerItem' }),
      'batchSize: must be 1 to 10000, is 0',
    ],
    [
      'batch size with per item is valid',
      withStage({ name: 'split', image: 'x', batchSize: 10, fanOut: 'PerItem' }),
    ],
    [
      'failure policy unknown',
      (p) => (first(p).failurePolicy = 'Whatever' as 'Continue'),
      'failurePolicy: "Whatever" is not FailFast or Continue',
    ],
    [
      'continue needs fan out',
      (p) => (first(p).failurePolicy = 'Continue'),
      'Continue is only allowed on a stage with fanOut',
    ],
    [
      'max failed percent above 100',
      withStage({
        name: 'split',
        image: 'x',
        fanOut: 'PerItem',
        failurePolicy: 'Continue',
        maxFailedPercent: 101,
      }),
      'maxFailedPercent: must be 0 to 100',
    ],
    [
      'max failed percent needs continue',
      withStage({ name: 'split', image: 'x', fanOut: 'PerItem', maxFailedPercent: 5 }),
      'maxFailedPercent: is only allowed with failurePolicy Continue',
    ],
    [
      'max failed percent valid',
      withStage({
        name: 'split',
        image: 'x',
        fanOut: 'PerItem',
        failurePolicy: 'Continue',
        maxFailedPercent: 0,
      }),
    ],
    [
      'retry attempts zero',
      (p) => (first(p).retry = { maxAttempts: 0 }),
      'retry.maxAttempts: must be 1 to 100',
    ],
    [
      'retry attempts above 100',
      (p) => (first(p).retry = { maxAttempts: 101 }),
      'retry.maxAttempts: must be 1 to 100',
    ],
    [
      'backoff type unknown',
      (p) =>
        (first(p).retry = {
          maxAttempts: 2,
          backoff: { type: 'Linear' as 'Fixed', initial: '1s' },
        }),
      'backoff.type',
    ],
    [
      'backoff initial required',
      (p) => (first(p).retry = { maxAttempts: 2, backoff: { type: 'Fixed' } as never }),
      'backoff.initial: is required',
    ],
    [
      'fixed backoff with max',
      (p) =>
        (first(p).retry = { maxAttempts: 2, backoff: { type: 'Fixed', initial: '1s', max: '1m' } }),
      'backoff.max: is only allowed with type Exponential',
    ],
    [
      'exponential max below initial',
      (p) =>
        (first(p).retry = {
          maxAttempts: 2,
          backoff: { type: 'Exponential', initial: '1m', max: '1s' },
        }),
      'backoff.max: must be at least initial',
    ],
    [
      'exponential max compares units',
      (p) =>
        (first(p).retry = {
          maxAttempts: 2,
          backoff: { type: 'Exponential', initial: '90s', max: '1m30s' },
        }),
    ],
    [
      'exponential backoff is valid',
      (p) =>
        (first(p).retry = {
          maxAttempts: 3,
          backoff: { type: 'Exponential', initial: '10s', max: '2m' },
        }),
    ],
    [
      'rate limit max without period',
      (p) => (first(p).rateLimit = { max: 5 }),
      'max and period are set together',
    ],
    [
      'rate limit with neither max nor pause',
      (p) => (first(p).rateLimit = { period: '1m' }),
      'sets max and period, or pause',
    ],
    [
      'rate limit max zero',
      (p) => (first(p).rateLimit = { max: 0, period: '1m' }),
      'rateLimit.max: must be 1 or more, is 0',
    ],
    [
      'rate limit pause max below initial',
      (p) => (first(p).rateLimit = { pause: { initial: '1m', max: '1s' } }),
      'rateLimit.pause: max must be at least initial',
    ],
    [
      'rate limit pause needs both',
      (p) => (first(p).rateLimit = { pause: { initial: '1m' } as never }),
      'rateLimit.pause.max: is required',
    ],
    ['rate limit max and period valid', (p) => (first(p).rateLimit = { max: 5, period: '1m' })],
    [
      'rate limit pause only is valid',
      (p) => (first(p).rateLimit = { pause: { initial: '10s', max: '1m' } }),
    ],
    [
      'stage timeout below one second',
      (p) => (first(p).timeout = '999ms'),
      'spec.stages[0].timeout: must be at least 1s',
    ],
    [
      'worker min above max',
      withStage({ name: 'enrich', image: 'x', worker: { replicas: { min: 3, max: 1 } } }),
      'spec.stages[1].worker.replicas: min 3 is greater than max 1',
    ],
    [
      'worker max zero',
      (p) => (first(p).worker = { replicas: { min: 0, max: 0 } }),
      'worker.replicas.max: must be 1 or more',
    ],
    [
      'worker min negative',
      (p) => (first(p).worker = { replicas: { min: -1, max: 1 } }),
      'worker.replicas.min: must be 0 or more',
    ],
    [
      'worker capacity above maximum',
      (p) => (first(p).worker = { replicas: { min: 1, max: 2 }, capacity: 1025 }),
      'worker.capacity: must be 1 to 1024',
    ],
    [
      'worker capacity zero',
      (p) => (first(p).worker = { replicas: { min: 1, max: 2 }, capacity: 0 }),
      'worker.capacity: must be 1 to 1024, is 0',
    ],
    [
      'worker capacity omitted is valid',
      (p) => (first(p).worker = { replicas: { min: 1, max: 2 } }),
    ],
    ['worker min zero is valid', (p) => (first(p).worker = { replicas: { min: 0, max: 1 } })],
    [
      'worker mode unknown',
      (p) => (first(p).worker = { mode: 'Pod' as 'Job', replicas: { min: 1, max: 1 } }),
      'spec.stages[0].worker.mode: "Pod" is not Deployment or Job',
    ],
    [
      'worker without replicas needs mode Job',
      (p) => (first(p).worker = {}),
      'spec.stages[0].worker.replicas: is required with mode Deployment',
    ],
    [
      'job stage with replicas',
      (p) => {
        first(p).maxParallel = 1;
        first(p).worker = { mode: 'Job', replicas: { min: 1, max: 1 } };
      },
      'spec.stages[0].worker.replicas: is not allowed with mode Job',
    ],
    [
      'job stage with capacity 2',
      (p) => {
        first(p).maxParallel = 1;
        first(p).worker = { mode: 'Job', capacity: 2 };
      },
      'spec.stages[0].worker.capacity: must be 1 with mode Job',
    ],
    [
      'job stage without maxParallel',
      (p) => (first(p).worker = { mode: 'Job' }),
      'spec.stages[0].maxParallel: is required with worker mode Job',
    ],
    [
      'job stage is valid',
      (p) => {
        first(p).maxParallel = 2;
        first(p).worker = { mode: 'Job', capacity: 1, terminationGracePeriodSeconds: 60 };
      },
    ],
    [
      'service account not a subdomain',
      (p) => (first(p).worker = { ...deployment, serviceAccountName: 'Data_Worker' }),
      'worker.serviceAccountName: "Data_Worker" is not a DNS-1123 subdomain of at most 253 characters',
    ],
    [
      'image pull secret not a subdomain',
      (p) =>
        (first(p).worker = { ...deployment, imagePullSecrets: [{ name: 'ok' }, { name: 'A' }] }),
      'worker.imagePullSecrets[1].name: "A" is not a DNS-1123 subdomain',
    ],
    [
      'termination grace period negative',
      (p) => (first(p).worker = { ...deployment, terminationGracePeriodSeconds: -1 }),
      'worker.terminationGracePeriodSeconds: must be 0 or more, is -1',
    ],
    [
      'pod label key invalid',
      (p) => (first(p).worker = { ...deployment, podLabels: { '-bad': 'x' } }),
      'worker.podLabels[-bad]: the key is not a Kubernetes qualified name',
    ],
    [
      'pod annotation key invalid',
      (p) => (first(p).worker = { ...deployment, podAnnotations: { 'a b': 'x' } }),
      'worker.podAnnotations[a b]: the key is not a Kubernetes qualified name',
    ],
    [
      'toleration seconds fractional',
      (p) => (first(p).worker = { ...deployment, tolerations: [{ tolerationSeconds: 1.5 }] }),
      'worker.tolerations[0].tolerationSeconds: must be an integer, is 1.5',
    ],
    [
      'pod security context numbers fractional',
      (p) =>
        (first(p).worker = {
          ...deployment,
          podSecurityContext: { runAsUser: 1.5, supplementalGroups: [1, 2.5] },
        }),
      'worker.podSecurityContext.supplementalGroups[1]: must be an integer, is 2.5',
    ],
    [
      'security context run as group fractional',
      (p) => (first(p).worker = { ...deployment, securityContext: { runAsGroup: 0.5 } }),
      'worker.securityContext.runAsGroup: must be an integer, is 0.5',
    ],
    [
      'env name required',
      (p) => (first(p).worker = { ...deployment, env: [{ name: '', value: 'x' }] }),
      'worker.env[0].name: is required',
    ],
    [
      'env name reserved',
      (p) => (first(p).worker = { ...deployment, env: [{ name: 'CELLO_TOKEN', value: 'x' }] }),
      'worker.env[0].name: "CELLO_TOKEN" starts with CELLO_, which is reserved for the variables the orchestrator sets',
    ],
    [
      'env name with equals sign',
      (p) => (first(p).worker = { ...deployment, env: [{ name: 'A=B', value: 'x' }] }),
      `worker.env[0].name: "A=B" must be printable ASCII without '='`,
    ],
    [
      'env value and valueFrom',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [{ name: 'A', value: 'x', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } }],
        }),
      'worker.env[0].valueFrom: is not allowed when value is set',
    ],
    [
      'valueFrom with no source',
      (p) => (first(p).worker = { ...deployment, env: [{ name: 'A', valueFrom: {} }] }),
      'worker.env[0].valueFrom: sets none of secretKeyRef, configMapKeyRef, fieldRef, resourceFieldRef and fileKeyRef',
    ],
    [
      'valueFrom with two sources',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [
            {
              name: 'A',
              valueFrom: {
                secretKeyRef: { name: 's', key: 'k' },
                fieldRef: { fieldPath: 'metadata.name' },
              },
            },
          ],
        }),
      'worker.env[0].valueFrom: sets more than one of secretKeyRef, configMapKeyRef, fieldRef, resourceFieldRef and fileKeyRef',
    ],
    [
      'key selector with an invalid key',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [{ name: 'A', valueFrom: { configMapKeyRef: { name: 'c', key: '..x' } } }],
        }),
      'worker.env[0].valueFrom.configMapKeyRef.key: "..x" is not a Secret or ConfigMap key',
    ],
    [
      'field path unsupported',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [{ name: 'A', valueFrom: { fieldRef: { fieldPath: 'spec.containers' } } }],
        }),
      'worker.env[0].valueFrom.fieldRef.fieldPath: "spec.containers" is not a supported pod field',
    ],
    [
      'field path of a label is valid',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [{ name: 'A', valueFrom: { fieldRef: { fieldPath: "metadata.labels['app']" } } }],
        }),
    ],
    [
      'resource field unsupported',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [{ name: 'A', valueFrom: { resourceFieldRef: { resource: 'limits.gpu' } } }],
        }),
      'worker.env[0].valueFrom.resourceFieldRef.resource: "limits.gpu" is not one of',
    ],
    [
      'cpu divisor unsupported',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [
            {
              name: 'A',
              valueFrom: { resourceFieldRef: { resource: 'limits.cpu', divisor: '2' } },
            },
          ],
        }),
      'worker.env[0].valueFrom.resourceFieldRef.divisor: "2" is not supported with limits.cpu; use 1m or 1',
    ],
    [
      'byte divisor unsupported',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [
            {
              name: 'A',
              valueFrom: { resourceFieldRef: { resource: 'limits.memory', divisor: '5Mi' } },
            },
          ],
        }),
      'worker.env[0].valueFrom.resourceFieldRef.divisor: "5Mi" is not supported with limits.memory',
    ],
    [
      'file key selector without a volume',
      (p) =>
        (first(p).worker = {
          ...deployment,
          env: [
            {
              name: 'A',
              valueFrom: { fileKeyRef: { key: 'k', path: 'p', volumeName: '' } },
            },
          ],
        }),
      'worker.env[0].valueFrom.fileKeyRef.volumeName: is required',
    ],
    [
      'envFrom with no source',
      (p) => (first(p).worker = { ...deployment, envFrom: [{}] }),
      'worker.envFrom[0]: sets neither secretRef nor configMapRef',
    ],
    [
      'envFrom with both sources',
      (p) =>
        (first(p).worker = {
          ...deployment,
          envFrom: [{ secretRef: { name: 's' }, configMapRef: { name: 'c' } }],
        }),
      'worker.envFrom[0]: sets both secretRef and configMapRef',
    ],
    [
      'envFrom prefix reserved',
      (p) =>
        (first(p).worker = {
          ...deployment,
          envFrom: [{ prefix: 'CELLO_', secretRef: { name: 's' } }],
        }),
      'worker.envFrom[0].prefix: "CELLO_" starts with CELLO_',
    ],
    [
      'envFrom source name invalid',
      (p) => (first(p).worker = { ...deployment, envFrom: [{ secretRef: { name: 'S' } }] }),
      'worker.envFrom[0].secretRef.name: "S" is not a DNS-1123 subdomain',
    ],
    [
      'image with a lone surrogate',
      (p) => (first(p).image = 'a\ud800b'),
      'spec.stages[0].image: contains a lone surrogate',
    ],
    [
      'command with a lone surrogate',
      (p) => (first(p).command = ['ok', '\udc00']),
      'spec.stages[0].command[1]: contains a lone surrogate',
    ],
    ['astral characters are well formed', (p) => (first(p).command = ['😀'])],
  ];

  it.each(cases)('%s', (_name, edit, want) => {
    const p = validBase();
    edit(p);
    const problems = validatePipeline(p);
    if (want === undefined) {
      expect(problems).toEqual([]);
      return;
    }
    expect(problems.join('\n')).toContain(want);
  });

  it('formats every problem as pipeline: <name>: <path>: <message>', () => {
    const p = validBase();
    first(p).worker = { replicas: { min: 3, max: 1 } };
    expect(validatePipeline(p)).toEqual([
      'pipeline: demo: spec.stages[0].worker.replicas: min 3 is greater than max 1',
    ]);
  });

  it('reports every violation, not just the first', () => {
    const problems = validatePipeline({ name: '', stages: [{ name: 'Bad', image: '' }] });
    const text = problems.join('\n');
    for (const want of ['metadata.name', 'spec.stages[0].name', 'spec.stages[0].image']) {
      expect(text).toContain(want);
    }
    expect(problems).toHaveLength(3);
  });
});

describe('label and annotation rules', () => {
  const long = 'a'.repeat(64);
  it.each([
    [
      'plain',
      { team: 'data', yes: 'true' },
      { owner: 'pipelines@example.com', 'example.com/note': 'any text: with\nnewlines' },
      undefined,
    ],
    ['prefixed key', { 'app.kubernetes.io/name': 'cello' }, undefined, undefined],
    ['empty value', { flag: '' }, undefined, undefined],
    ['key with a space', { 'a b': 'v' }, undefined, 'metadata.labels[a b]'],
    ['key with a colon', { 'a: b': 'v' }, undefined, 'metadata.labels[a: b]'],
    ['key too long', { [long]: 'v' }, undefined, `metadata.labels[${long}]`],
    [
      'empty name after prefix',
      { 'example.com/': 'v' },
      undefined,
      'metadata.labels[example.com/]',
    ],
    ['bad prefix', { 'Bad_Prefix/name': 'v' }, undefined, 'metadata.labels[Bad_Prefix/name]'],
    ['value with a newline', { k: 'x\n  evil: true' }, undefined, 'metadata.labels[k]'],
    ['value too long', { k: long }, undefined, 'metadata.labels[k]'],
    ['annotation key with a space', undefined, { 'a b': 'v' }, 'metadata.annotations[a b]'],
    [
      'annotation value with a lone surrogate',
      undefined,
      { k: '\ud800' },
      'metadata.annotations[k]: contains a lone surrogate',
    ],
  ] as [
    string,
    Record<string, string> | undefined,
    Record<string, string> | undefined,
    string | undefined,
  ][])('%s', (_name, labels, annotations, wantPath) => {
    const p = { ...validBase(), ...(labels && { labels }), ...(annotations && { annotations }) };
    const problems = validatePipeline(p).join('\n');
    if (wantPath === undefined) expect(problems).toBe('');
    else expect(problems).toContain(wantPath);
  });
});

describe('pipelineWarnings', () => {
  it('names a PerAvailableWorker stage and does not fail validation', () => {
    const p = validBase();
    p.stages.push({ name: 'batch', image: 'x', fanOut: 'PerAvailableWorker' });
    expect(pipelineWarnings(p)).toEqual([
      'pipeline: demo: spec.stages[1].fanOut: PerAvailableWorker is deprecated; use PerItem with maxParallel',
    ]);
    expect(validatePipeline(p)).toEqual([]);
  });

  it('has nothing to say about PerItem', () => {
    const p = validBase();
    p.stages.push({ name: 'batch', image: 'x', fanOut: 'PerItem' });
    expect(pipelineWarnings(p)).toEqual([]);
  });
});
