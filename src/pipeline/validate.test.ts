import { describe, expect, it } from 'vitest';
import type { Pipeline, Stage } from './types.js';
import { validatePipeline } from './validate.js';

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
