import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Client,
  ForbiddenError,
  UnauthorizedError,
  defineTask,
  jsonLogger,
  staticToken,
  tokenFile,
} from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import {
  advance,
  captureLogger,
  countRequests,
  startWorker,
  until,
  useFakeClock,
} from './session.fixture.js';

const secret = 's3cr3t-token-value';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const echo = defineTask({ name: 'echo', handler: (input: unknown) => input });

/** A task that returns when its signal aborts, and the causes it saw. */
function waiting(causes: unknown[]) {
  return defineTask({
    name: 'wait',
    handler: (_input, ctx) =>
      new Promise<null>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          causes.push(ctx.signal.reason);
          resolve(null);
        });
      }),
  });
}

describe('worker credentials', () => {
  it('sends the bearer token with every request', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'echo', input: 1 });
    orchestrator.enqueue({ name: 'echo', input: { big: 'x' }, maxAttempts: 1 });
    const started = startWorker(orchestrator, { credentials: staticToken(secret) }, (w) =>
      w.register(echo),
    );
    await until(() => orchestrator.results().length === 2);
    await advance(3_000); // heartbeats
    await started.stop();

    const requests = orchestrator.requests();
    expect(requests.map((r) => r.method + ' ' + r.path.replace(/[0-9a-f-]{36}/g, '{id}'))).toEqual(
      expect.arrayContaining([
        'POST /v1/workers',
        'POST /v1/workers/{id}/heartbeat',
        'POST /v1/workers/{id}/poll',
        'POST /v1/workers/{id}/tasks/{id}/result',
        'DELETE /v1/workers/{id}',
      ]),
    );
    for (const request of requests) {
      expect(request.headers['authorization'], `${request.method} ${request.path}`).toBe(
        `Bearer ${secret}`,
      );
    }
  });

  it('reads CELLO_TOKEN when no credentials are given', async () => {
    vi.stubEnv('CELLO_TOKEN', 'from-env\n');
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { credentials: undefined }, (w) => w.register(echo));
    await until(() => orchestrator.registrations().length === 1);
    await started.stop();
    expect(orchestrator.requests()[0]?.headers['authorization']).toBe('Bearer from-env');
  });

  it('sends no Authorization header with credentials null, whatever the environment says', async () => {
    vi.stubEnv('CELLO_TOKEN', 'from-env');
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { credentials: null }, (w) => w.register(echo));
    await until(() => orchestrator.registrations().length === 1);
    await started.stop();
    expect(orchestrator.requests().every((r) => !('authorization' in r.headers))).toBe(true);
  });

  describe('token file', () => {
    let dir: string;
    let path: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'cello-token-'));
      path = join(dir, 'token');
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('uses a rotated token for the next request', async () => {
      await writeFile(path, 'token-one\n');
      const orchestrator = new FakeOrchestrator();
      const started = startWorker(orchestrator, { credentials: tokenFile(path) }, (w) =>
        w.register(echo),
      );
      await until(() => countRequests(orchestrator, 'POST', '/heartbeat') > 0);
      await writeFile(path, 'token-two\n');
      const seen = orchestrator.requests().length;
      await until(() => orchestrator.requests().length > seen + 2);
      await started.stop();

      const requests = orchestrator.requests();
      expect(requests[0]?.headers['authorization']).toBe('Bearer token-one');
      expect(requests.at(-1)?.headers['authorization']).toBe('Bearer token-two');
    });

    it('ends run at once, naming the file and not a token, when the file is missing', async () => {
      const orchestrator = new FakeOrchestrator();
      const started = startWorker(orchestrator, { credentials: tokenFile(path) }, (w) =>
        w.register(echo),
      );
      const rejection = expect(started.done).rejects.toThrow(
        new RegExp(`^credentials for POST /v1/workers: cello: read token file: .*${path}`),
      );
      await advance(100);
      await rejection;
      expect(orchestrator.requests()).toEqual([]); // not retried, no request sent
    });
  });

  it('does not retry a token that cannot be a header value', async () => {
    const orchestrator = new FakeOrchestrator();
    const started = startWorker(orchestrator, { credentials: staticToken('bad\ntoken') }, (w) =>
      w.register(echo),
    );
    const rejection = expect(started.done).rejects.toThrow(
      'credentials for POST /v1/workers: the token contains characters that cannot be sent in a header',
    );
    await advance(100);
    await rejection;
    expect(orchestrator.requests()).toEqual([]);
  });

  it('puts no token in a log line or an error, over a full run with a refusal', async () => {
    const lines: string[] = [];
    const logger = jsonLogger({ level: 'debug', write: (line) => lines.push(line) });
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'echo', input: 1 });
    const causes: unknown[] = [];
    orchestrator.enqueue({ name: 'wait' });
    const started = startWorker(orchestrator, { logger, credentials: staticToken(secret) }, (w) =>
      w.register(echo).register(waiting(causes)),
    );
    await until(() => orchestrator.results().length === 1);
    orchestrator.failNext('POST', '/heartbeat', 1, 401);
    const outcome = started.done.catch((e: unknown) => e);
    await until(() => causes.length === 1);
    const error = await outcome;

    expect(error).toBeInstanceOf(UnauthorizedError);
    const everything = lines.join('') + String((error as Error).stack) + String(causes[0]);
    expect(everything).not.toContain(secret);
    expect(lines.some((l) => l.includes('heartbeat refused; ending the session'))).toBe(true);
  });
});

describe('refused credentials', () => {
  it('rejects run at once when the registration is refused', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.failNext('POST', '/v1/workers', 1, 401);
    const started = startWorker(orchestrator, {}, (w) => w.register(echo));
    const rejection = expect(started.done).rejects.toThrow(UnauthorizedError);
    await advance(100);
    await rejection;
    expect(countRequests(orchestrator, 'POST', '/v1/workers')).toBe(1);
  });

  it('ends the session without registering again when a heartbeat is refused', async () => {
    const orchestrator = new FakeOrchestrator();
    orchestrator.enqueue({ name: 'wait' });
    const causes: unknown[] = [];
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(waiting(causes)));
    await until(() => orchestrator.registrations().length === 1);
    await advance(100);
    orchestrator.failNext('POST', '/heartbeat', 1, 401);

    const outcome = started.done.catch((e: unknown) => e);
    await until(() => causes.length === 1);
    const error = await outcome;

    expect(error).toBeInstanceOf(UnauthorizedError);
    expect((error as Error).message).toMatch(
      /^worker: heartbeat: orchestrator returned 401 unauthenticated/,
    );
    expect(causes[0]).toBe(error); // the handler's signal aborted with the refusal
    await advance(10_000);
    expect(orchestrator.registrations()).toHaveLength(1);
    expect(records.find((r) => r.level === 'error')).toMatchObject({
      msg: 'heartbeat refused; ending the session',
    });
  });

  it('ends the session when a poll is refused', async () => {
    const orchestrator = new FakeOrchestrator({ pollTimeoutSeconds: 1 });
    const { logger, records } = captureLogger();
    const started = startWorker(orchestrator, { logger }, (w) => w.register(echo));
    await until(() => orchestrator.registrations().length === 1);
    orchestrator.failNext('POST', '/poll', 1, 403);
    const outcome = started.done.catch((e: unknown) => e);
    await until(() => records.some((r) => r.msg === 'poll refused; ending the session'));
    expect(await outcome).toBeInstanceOf(ForbiddenError);
    expect(orchestrator.registrations()).toHaveLength(1);
  });
});

describe('client credentials', () => {
  it('sends the bearer token, and nothing with credentials null', async () => {
    const seen: (string | null)[] = [];
    const fetchStub = ((_input: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return Promise.resolve(Response.json({ pipelines: [] }));
    }) as typeof fetch;
    vi.stubEnv('CELLO_TOKEN', 'from-env');
    const base = { baseUrl: 'http://orchestrator.test', fetch: fetchStub };
    await new Client({ ...base, credentials: staticToken(secret) }).listPipelines();
    await new Client(base).listPipelines();
    await new Client({ ...base, credentials: null }).listPipelines();
    expect(seen).toEqual([`Bearer ${secret}`, 'Bearer from-env', null]);
  });
});
