import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  RejectedError,
  UnauthorizedError,
  UnavailableError,
} from './errors.js';
import { Transport, parseBaseUrl } from './transport.js';
import { advance, useFakeClock } from './worker/session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

function transportFor(fetchStub: typeof fetch): Transport {
  return new Transport({ baseUrl: 'http://orchestrator.test', fetch: fetchStub });
}

const call = (transport: Transport, signal?: AbortSignal) =>
  transport.request({ op: 'test: call', method: 'GET', path: '/x', timeoutMs: 1_000, signal });

describe('Transport errors', () => {
  it.each([
    [400, RejectedError, false],
    [401, UnauthorizedError, false],
    [403, ForbiddenError, false],
    [404, NotFoundError, false],
    [409, ConflictError, false],
    [422, RejectedError, false],
    [429, RateLimitedError, false],
    [500, UnavailableError, true],
    [503, UnavailableError, true],
  ])('maps status %i to %o', async (status, errorClass, unavailable) => {
    const transport = transportFor(() =>
      Promise.resolve(Response.json({ code: 'some_code', error: 'some text' }, { status })),
    );
    const error: unknown = await call(transport).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(errorClass);
    expect(error instanceof UnavailableError).toBe(unavailable);
    expect(error).toMatchObject({ status, code: 'some_code' });
    expect((error as Error).message).toBe(
      `test: call: orchestrator returned ${status} some_code: some text`,
    );
  });

  it.each([
    ['5', 5_000],
    [' 7 ', 7_000],
    ['0', 0],
    ['Wed, 21 Oct 2026 07:28:00 GMT', undefined],
    ['-1', undefined],
    ['1.5', undefined],
    [null, undefined],
  ])('reads the Retry-After header %j as %j ms', async (header, ms) => {
    const transport = transportFor(() =>
      Promise.resolve(
        new Response('{}', {
          status: 503,
          headers: header === null ? {} : { 'retry-after': header },
        }),
      ),
    );
    const error: unknown = await call(transport).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnavailableError);
    expect((error as UnavailableError).retryAfterMs).toBe(ms);
  });

  it('leaves the code out of the message when the orchestrator sent none', async () => {
    const transport = transportFor(() =>
      Promise.resolve(new Response('not json', { status: 502 })),
    );
    await expect(call(transport)).rejects.toThrow('test: call: orchestrator returned 502: ');
  });

  it('reads at most 64 KiB of an error body and cancels the rest', async () => {
    let cancelled = false;
    let produced = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 16_384;
        controller.enqueue(new Uint8Array(16_384).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const transport = transportFor(() => Promise.resolve(new Response(body, { status: 500 })));
    await expect(call(transport)).rejects.toBeInstanceOf(UnavailableError);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(65_536 + 4 * 16_384);
  });

  it('reports a failing fetch as unavailable with the cause', async () => {
    const cause = new TypeError('fetch failed');
    const transport = transportFor(() => Promise.reject(cause));
    const error: unknown = await call(transport).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnavailableError);
    expect(error).toMatchObject({ status: 0, code: '' });
    expect((error as Error).message).toBe(
      'test: call: orchestrator unreachable: GET /x: fetch failed',
    );
  });

  it('times out as unavailable', async () => {
    const transport = transportFor(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        }),
    );
    const outcome = call(transport).catch((e: unknown) => e);
    await advance(1_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(UnavailableError);
    expect((error as Error).message).toContain('timed out after 1000ms');
  });

  it('throws the caller signal reason when the caller aborted', async () => {
    const transport = transportFor(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        }),
    );
    const controller = new AbortController();
    const outcome = call(transport, controller.signal).catch((e: unknown) => e);
    const reason = new Error('shutting down');
    controller.abort(reason);
    expect(await outcome).toBe(reason);
  });
});

describe('Transport.json', () => {
  it('sends a JSON body and parses the response; an empty body is undefined', async () => {
    const seen: { body?: unknown; type?: string | null } = {};
    const transport = transportFor((_url, init) => {
      seen.body = init?.body;
      seen.type = new Headers(init?.headers).get('content-type');
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const out = await transport.json({
      op: 'test: json',
      method: 'POST',
      path: '/x',
      timeoutMs: Infinity,
      json: { a: 1 },
    });
    expect(out).toBeUndefined();
    expect(seen).toEqual({ body: '{"a":1}', type: 'application/json' });
  });

  it('reports a malformed 2xx body as unavailable', async () => {
    const transport = transportFor(() => Promise.resolve(new Response('{', { status: 200 })));
    await expect(
      transport.json({ op: 'test: json', method: 'GET', path: '/x', timeoutMs: 1_000 }),
    ).rejects.toBeInstanceOf(UnavailableError);
  });
});

describe('parseBaseUrl', () => {
  it.each([
    ['http://orchestrator:8080', 'http://orchestrator:8080'],
    ['https://orchestrator.example/', 'https://orchestrator.example'],
    ['http://orchestrator/base///', 'http://orchestrator/base'],
  ])('accepts %s', (raw, want) => {
    expect(parseBaseUrl(raw)).toBe(want);
  });

  it.each([
    ['orchestrator', /^parse "orchestrator": /],
    ['ftp://orchestrator', /^"ftp:\/\/orchestrator": scheme must be http or https$/],
    ['http://', /^parse "http:\/\/": |host is empty/],
  ])('rejects %s', (raw, message) => {
    expect(() => parseBaseUrl(raw)).toThrow(message);
  });
});
