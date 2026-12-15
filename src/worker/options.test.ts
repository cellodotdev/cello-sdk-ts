import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDrainTimeoutMs, resolveOptions, resolveScope } from './options.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveScope', () => {
  it('returns undefined when neither variable is set or both are empty', () => {
    expect(resolveScope({})).toBeUndefined();
    expect(resolveScope({ CELLO_WORKER_NAMESPACE: '', CELLO_WORKER_PIPELINE: '' })).toBeUndefined();
  });

  it.each([
    [{ CELLO_WORKER_NAMESPACE: 'cello-dev' }],
    [{ CELLO_WORKER_PIPELINE: 'hello' }],
    [{ CELLO_WORKER_NAMESPACE: 'cello-dev', CELLO_WORKER_PIPELINE: '' }],
  ])('rejects one variable without the other: %j', (env) => {
    expect(() => resolveScope(env)).toThrow(
      'worker: CELLO_WORKER_NAMESPACE and CELLO_WORKER_PIPELINE must be set together',
    );
  });
});

describe('resolveDrainTimeoutMs', () => {
  it('keeps the option when the variable is unset or empty', () => {
    expect(resolveDrainTimeoutMs(20_000, {})).toBe(20_000);
    expect(resolveDrainTimeoutMs(20_000, { CELLO_WORKER_DRAIN_TIMEOUT_SECONDS: '' })).toBe(20_000);
  });

  it.each([
    ['1', 1_000],
    ['120', 120_000],
    ['86400', 86_400_000],
  ])('turns CELLO_WORKER_DRAIN_TIMEOUT_SECONDS=%j into milliseconds', (value, ms) => {
    expect(resolveDrainTimeoutMs(20_000, { CELLO_WORKER_DRAIN_TIMEOUT_SECONDS: value })).toBe(ms);
  });

  it.each(['0', '86401', '1.5', '-3', 'x'])(
    'rejects CELLO_WORKER_DRAIN_TIMEOUT_SECONDS=%j',
    (value) => {
      expect(() =>
        resolveDrainTimeoutMs(20_000, { CELLO_WORKER_DRAIN_TIMEOUT_SECONDS: value }),
      ).toThrow(
        `worker: CELLO_WORKER_DRAIN_TIMEOUT_SECONDS=${JSON.stringify(value)} is not an integer from 1 to 86400`,
      );
    },
  );

  it('lets the variable win over drainTimeoutMs in resolveOptions', () => {
    vi.stubEnv('CELLO_WORKER_DRAIN_TIMEOUT_SECONDS', '7');
    const resolved = resolveOptions({ baseUrl: 'http://orchestrator.test', drainTimeoutMs: 3_000 });
    expect(resolved.drainTimeoutMs).toBe(7_000);
  });
});
