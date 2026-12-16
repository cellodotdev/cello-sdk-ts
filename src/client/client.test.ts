import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Client,
  ConflictError,
  NotFoundError,
  RateLimitedError,
  RejectedError,
  UnavailableError,
  WaitRunError,
} from '../index.js';
import { advance, useFakeClock } from '../worker/session.fixture.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

type Responder = (seen: Seen, call: number) => Response | Promise<Response>;

function stub(responder: Responder): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const stubbed = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const entry: Seen = {
      method: init?.method ?? 'GET',
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    seen.push(entry);
    const response = Promise.resolve(responder(entry, seen.length));
    const signal = init?.signal;
    if (!signal) return response;
    // A real fetch rejects with the abort reason.
    return Promise.race([
      response,
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error));
      }),
    ]);
  };
  return { fetch: stubbed, seen };
}

const runJson = (extra: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  namespace: 'prod',
  pipeline: 'ingest',
  state: 'running',
  stage: 'extract',
  stageIndex: 0,
  stageCount: 2,
  failedTasks: 0,
  priority: 0,
  startedAt: '2026-12-06T10:00:00.123456Z',
  ...extra,
});

const detailJson = (state: string) =>
  runJson({
    state,
    finishedAt: state === 'running' ? undefined : '2026-12-06T10:05:00Z',
    stages: [
      {
        index: 0,
        name: 'extract',
        total: 3,
        tasks: { queued: 0, assigned: 1, succeeded: 2, failed: 0, cancelled: 0 },
      },
    ],
  });

const clientFor = (fetchStub: typeof fetch, timeoutMs?: number) =>
  new Client({
    baseUrl: 'http://orchestrator.test/',
    fetch: fetchStub,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

describe('Client options', () => {
  it('needs an orchestrator URL', () => {
    vi.stubEnv('CELLO_ORCHESTRATOR_URL', '');
    expect(() => new Client()).toThrow('client: CELLO_ORCHESTRATOR_URL is not set');
  });

  it('reads CELLO_ORCHESTRATOR_URL and validates it', async () => {
    vi.stubEnv('CELLO_ORCHESTRATOR_URL', 'http://from-env.test');
    const { fetch, seen } = stub(() => Response.json({ pipelines: [] }));
    await new Client({ fetch }).listPipelines();
    expect(seen[0]?.url).toBe('http://from-env.test/v1/pipelines');
    expect(() => new Client({ baseUrl: 'ftp://orchestrator' })).toThrow(
      'client: orchestrator URL: "ftp://orchestrator": scheme must be http or https',
    );
  });
});

describe('triggerRun', () => {
  it('starts a run and tells a new run from a repeated one', async () => {
    const { fetch } = stub((_seen, call) =>
      Response.json(runJson(), { status: call === 1 ? 201 : 200 }),
    );
    const client = clientFor(fetch);
    const first = await client.triggerRun('prod', 'ingest');
    expect(first.created).toBe(true);
    expect(first.run).toEqual({
      id: '00000000-0000-4000-8000-000000000001',
      namespace: 'prod',
      pipeline: 'ingest',
      state: 'running',
      stage: 'extract',
      stageIndex: 0,
      stageCount: 2,
      failedTasks: 0,
      priority: 0,
      startedAt: new Date('2026-12-06T10:00:00.123456Z'),
    });
    expect(first.run.startedAt.getTime()).toBe(Date.parse('2026-12-06T10:00:00.123Z'));
    expect((await client.triggerRun('prod', 'ingest')).created).toBe(false);
  });

  it('sends the input, the priority and the keys', async () => {
    const { fetch, seen } = stub(() => Response.json(runJson(), { status: 201 }));
    await clientFor(fetch).triggerRun('prod', 'ingest', {
      input: { userId: 'u1' },
      priority: 5,
      idempotencyKey: 'idem-1',
      concurrencyKey: 'conc-1',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=value',
    });
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: 'http://orchestrator.test/v1/pipelines/prod/ingest/runs',
      body: '{"input":{"userId":"u1"},"priority":5}',
    });
    expect(Object.fromEntries(seen[0]?.headers ?? [])).toEqual({
      'content-type': 'application/json',
      'idempotency-key': 'idem-1',
      'concurrency-key': 'conc-1',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=value',
    });
  });

  it('leaves out an unset input, a zero priority and empty keys', async () => {
    const { fetch, seen } = stub(() => Response.json(runJson(), { status: 201 }));
    await clientFor(fetch).triggerRun('prod', 'ingest', { priority: 0, idempotencyKey: '' });
    expect(seen[0]?.body).toBe('{}');
    expect([...(seen[0]?.headers.keys() ?? [])]).toEqual(['content-type']);
  });

  it('escapes the namespace and the pipeline name', async () => {
    const { fetch, seen } = stub(() => Response.json(runJson(), { status: 201 }));
    await clientFor(fetch).triggerRun('a/b', 'c d?e');
    expect(seen[0]?.url).toBe('http://orchestrator.test/v1/pipelines/a%2Fb/c%20d%3Fe/runs');
  });

  it('reports a 429 as RateLimitedError with the Retry-After and does not repeat the call', async () => {
    const { fetch, seen } = stub(() =>
      Response.json(
        { code: 'rate_limited', error: 'slow down' },
        { status: 429, headers: { 'retry-after': '2' } },
      ),
    );
    const error: unknown = await clientFor(fetch)
      .triggerRun('prod', 'ingest')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error).not.toBeInstanceOf(RejectedError);
    expect(error).not.toBeInstanceOf(UnavailableError);
    expect((error as RateLimitedError).retryAfterMs).toBe(2_000);
    await advance(10_000);
    expect(seen).toHaveLength(1);
  });

  it('keeps an unreachable orchestrator apart from a rejected request', async () => {
    const down = clientFor(() => Promise.reject(new TypeError('fetch failed')));
    const error: unknown = await down.triggerRun('prod', 'ingest').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnavailableError);
    expect(error).not.toBeInstanceOf(RejectedError);
    expect((error as Error).message).toBe(
      'client: trigger run: orchestrator unreachable: POST /v1/pipelines/prod/ingest/runs: fetch failed',
    );

    const invalid = clientFor(() =>
      Promise.resolve(
        Response.json(
          { code: 'invalid_request', error: 'priority is out of range' },
          { status: 400 },
        ),
      ),
    );
    const rejected: unknown = await invalid.triggerRun('prod', 'ingest').catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(RejectedError);
    expect(rejected).not.toBeInstanceOf(UnavailableError);
    expect(rejected).toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('reports an unknown pipeline as NotFoundError', async () => {
    const client = clientFor(() =>
      Promise.resolve(
        Response.json({ code: 'pipeline_not_found', error: 'no such pipeline' }, { status: 404 }),
      ),
    );
    await expect(client.triggerRun('prod', 'nope')).rejects.toThrow(NotFoundError);
  });
});

describe('getRun, cancelRun', () => {
  it('reads a run with its stages', async () => {
    const { fetch, seen } = stub(() => Response.json(detailJson('succeeded')));
    const run = await clientFor(fetch).getRun('abc/def');
    expect(seen[0]?.url).toBe('http://orchestrator.test/v1/runs/abc%2Fdef');
    expect(run.state).toBe('succeeded');
    expect(run.finishedAt).toEqual(new Date('2026-12-06T10:05:00Z'));
    expect(run.stages).toEqual([
      {
        index: 0,
        name: 'extract',
        total: 3,
        tasks: { queued: 0, assigned: 1, succeeded: 2, failed: 0, cancelled: 0 },
      },
    ]);
  });

  it('reports a conflict on cancel as ConflictError', async () => {
    const client = clientFor(() =>
      Promise.resolve(
        Response.json({ code: 'run_not_failed', error: 'run is not failed' }, { status: 409 }),
      ),
    );
    await expect(client.cancelRun('r1')).rejects.toThrow(ConflictError);
  });

  it('cancels with a POST and returns the run', async () => {
    const { fetch, seen } = stub(() => Response.json(runJson({ state: 'cancelled' })));
    const run = await clientFor(fetch).cancelRun('r1');
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: 'http://orchestrator.test/v1/runs/r1/cancel',
    });
    expect(run.state).toBe('cancelled');
  });

  it('rejects with the signal reason when the caller aborts', async () => {
    const { fetch } = stub(() => new Promise<Response>(() => undefined));
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const pending = clientFor(fetch)
      .getRun('r1', { signal: controller.signal })
      .catch((e: unknown) => e);
    controller.abort(reason);
    expect(await pending).toBe(reason);
  });
});

describe('waitRun', () => {
  it('returns as soon as the run is not running any more', async () => {
    const states = ['running', 'running', 'failed'];
    const { fetch, seen } = stub((_s, call) =>
      Response.json(detailJson(states[call - 1] ?? 'failed')),
    );
    const outcome = clientFor(fetch).waitRun('r1', { intervalMs: 1_000 });
    await advance(0);
    expect(seen).toHaveLength(1); // polls at once
    await advance(1_000);
    expect(seen).toHaveLength(2);
    await advance(1_000);
    expect((await outcome).state).toBe('failed');
    expect(seen).toHaveLength(3);
  });

  it('waits the Retry-After of a 503 instead of the interval', async () => {
    const { fetch, seen } = stub((_s, call) =>
      call === 1
        ? Response.json(
            { code: 'unavailable', error: 'down' },
            { status: 503, headers: { 'retry-after': '5' } },
          )
        : Response.json(detailJson('failed')),
    );
    const outcome = clientFor(fetch).waitRun('r1', { intervalMs: 2_000 });
    await advance(0);
    expect(seen).toHaveLength(1);
    await advance(4_900);
    expect(seen).toHaveLength(1);
    await advance(200);
    expect((await outcome).state).toBe('failed');
    expect(seen).toHaveLength(2);
  });

  it('keeps polling through an unavailable orchestrator', async () => {
    const { fetch, seen } = stub((_s, call) =>
      call === 1
        ? new Response('down', { status: 503 })
        : call === 2
          ? Response.json(detailJson('running'))
          : Response.json(detailJson('succeeded')),
    );
    const outcome = clientFor(fetch).waitRun('r1', { intervalMs: 500 });
    await advance(1_000);
    expect((await outcome).state).toBe('succeeded');
    expect(seen).toHaveLength(3);
  });

  it('ends the wait at once for any other error', async () => {
    const { fetch, seen } = stub(() =>
      Response.json({ code: 'run_not_found', error: 'no such run' }, { status: 404 }),
    );
    await expect(clientFor(fetch).waitRun('r1')).rejects.toThrow(NotFoundError);
    expect(seen).toHaveLength(1);
  });

  it('gives up after timeoutMs with the last run it read', async () => {
    const { fetch } = stub(() => Response.json(detailJson('running')));
    const outcome = clientFor(fetch)
      .waitRun('r1', { intervalMs: 1_000, timeoutMs: 2_500 })
      .catch((e: unknown) => e);
    await advance(3_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(WaitRunError);
    expect((error as WaitRunError).message).toBe('client: wait run: timed out after 2500ms');
    expect((error as WaitRunError).lastRun?.state).toBe('running');
    expect(((error as WaitRunError).cause as Error).message).toBe('timed out after 2500ms');
  });

  it('gives up when the signal aborts', async () => {
    const { fetch } = stub(() => Response.json(detailJson('running')));
    const controller = new AbortController();
    const outcome = clientFor(fetch)
      .waitRun('r1', { intervalMs: 1_000, signal: controller.signal })
      .catch((e: unknown) => e);
    await advance(1_500);
    const reason = new Error('shutting down');
    controller.abort(reason);
    const error = await outcome;
    expect(error).toBeInstanceOf(WaitRunError);
    expect((error as WaitRunError).message).toBe('client: wait run: aborted');
    expect((error as WaitRunError).cause).toBe(reason);
    expect((error as WaitRunError).lastRun?.state).toBe('running');
  });

  it('has no last run when it timed out before reading one', async () => {
    const { fetch } = stub(() => new Promise<Response>(() => undefined));
    const outcome = clientFor(fetch, Infinity)
      .waitRun('r1', { timeoutMs: 100 })
      .catch((e: unknown) => e);
    await advance(200);
    expect(((await outcome) as WaitRunError).lastRun).toBeUndefined();
  });
});

describe('listRuns, listPipelines', () => {
  it('encodes the filters', async () => {
    const { fetch, seen } = stub(() => Response.json({ runs: [runJson()], nextCursor: 'c2' }));
    const page = await clientFor(fetch).listRuns({
      namespace: 'prod',
      pipeline: 'ingest',
      state: 'failed',
      startedAfter: new Date('2026-12-01T00:00:00.5Z'),
      startedBefore: new Date('2026-12-06T00:00:00Z'),
      limit: 20,
      cursor: 'c1 +/=',
    });
    const url = new URL(seen[0]?.url ?? '');
    expect(url.pathname).toBe('/v1/runs');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      namespace: 'prod',
      pipeline: 'ingest',
      state: 'failed',
      startedAfter: '2026-12-01T00:00:00.500Z',
      startedBefore: '2026-12-06T00:00:00.000Z',
      limit: '20',
      cursor: 'c1 +/=',
    });
    expect(page.nextCursor).toBe('c2');
    expect(page.runs).toHaveLength(1);
  });

  it('sends no query without filters, sends a limit of 0 and leaves nextCursor out on the last page', async () => {
    const { fetch, seen } = stub(() => Response.json({ runs: [] }));
    const client = clientFor(fetch);
    const page = await client.listRuns();
    expect(seen[0]?.url).toBe('http://orchestrator.test/v1/runs');
    expect(page).toEqual({ runs: [] });
    await client.listRuns({ limit: 0 });
    expect(seen[1]?.url).toBe('http://orchestrator.test/v1/runs?limit=0');
  });

  it('lists pipelines of a namespace or of all', async () => {
    const { fetch, seen } = stub(() =>
      Response.json({
        pipelines: [
          {
            namespace: 'prod',
            name: 'ingest',
            generation: 3,
            stageCount: 2,
            observedAt: '2026-12-06T09:00:00Z',
          },
        ],
      }),
    );
    const client = clientFor(fetch);
    expect(await client.listPipelines('prod')).toEqual([
      {
        namespace: 'prod',
        name: 'ingest',
        generation: 3,
        stageCount: 2,
        observedAt: new Date('2026-12-06T09:00:00Z'),
      },
    ]);
    await client.listPipelines();
    expect(seen.map((s) => s.url)).toEqual([
      'http://orchestrator.test/v1/pipelines?namespace=prod',
      'http://orchestrator.test/v1/pipelines',
    ]);
  });

  it('reports an unreadable body as unavailable', async () => {
    const client = clientFor(() => Promise.resolve(new Response('<html>', { status: 200 })));
    await expect(client.listPipelines()).rejects.toThrow(UnavailableError);
  });
});
