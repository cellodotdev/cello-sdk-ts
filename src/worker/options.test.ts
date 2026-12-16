import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDrainTimeoutMs, resolveOptions, resolveScope } from './options.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveScope', () => {
  it('returns undefined when neither variable is set or both are empty', () => {
    expect(resolveScope(undefined, {})).toBeUndefined();
    expect(
      resolveScope(undefined, { CELLO_WORKER_NAMESPACE: '', CELLO_WORKER_PIPELINE: '' }),
    ).toBeUndefined();
  });

  it('returns the option when no variable is set', () => {
    const scope = { namespace: 'shop', pipeline: 'orders' };
    expect(resolveScope(scope, {})).toEqual(scope);
  });

  it('lets both variables win over the option', () => {
    const env = { CELLO_WORKER_NAMESPACE: 'cello-dev', CELLO_WORKER_PIPELINE: 'hello' };
    expect(resolveScope({ namespace: 'shop', pipeline: 'orders' }, env)).toEqual({
      namespace: 'cello-dev',
      pipeline: 'hello',
    });
  });

  it.each([
    [{ namespace: 'Shop', pipeline: 'orders' }, 'namespace "Shop" is not a DNS-1123 label'],
    [{ namespace: 'a.b', pipeline: 'orders' }, 'namespace "a.b" is not a DNS-1123 label'],
    [
      { namespace: 'a'.repeat(64), pipeline: 'orders' },
      `namespace "${'a'.repeat(64)}" is not a DNS-1123 label`,
    ],
    [{ namespace: 'shop', pipeline: 'a_b' }, 'pipeline "a_b" is not a DNS-1123 subdomain'],
    [{ namespace: 'shop', pipeline: '-a' }, 'pipeline "-a" is not a DNS-1123 subdomain'],
  ])('rejects the scope %j', (scope, text) => {
    expect(() => resolveScope(scope, {})).toThrow(`worker: scope ${text}`);
  });

  it.each([
    [{ CELLO_WORKER_NAMESPACE: 'cello-dev' }],
    [{ CELLO_WORKER_PIPELINE: 'hello' }],
    [{ CELLO_WORKER_NAMESPACE: 'cello-dev', CELLO_WORKER_PIPELINE: '' }],
  ])('rejects one variable without the other: %j', (env) => {
    expect(() => resolveScope(undefined, env)).toThrow(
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
