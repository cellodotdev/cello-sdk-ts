import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advance, useFakeClock } from '../worker/session.fixture.js';
import { FakeOrchestrator, type FakeOrchestratorOptions } from './orchestrator.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

async function send(o: FakeOrchestrator, method: string, path: string, body?: unknown) {
  const response = await o.fetch(o.url + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    json: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>),
  };
}

async function register(o: FakeOrchestrator, body: Record<string, unknown> = {}): Promise<string> {
  const { status, json } = await send(o, 'POST', '/v1/workers', {
    name: 'w',
    tasks: ['t'],
    capacity: 1,
    protocolVersions: ['1.0', '1.1'],
    ...body,
  });
  expect(status).toBe(201);
  return json?.['workerId'] as string;
}

const poll = (o: FakeOrchestrator, id: string) => send(o, 'POST', `/v1/workers/${id}/poll`);
const report = (o: FakeOrchestrator, id: string, taskId: string, body: unknown) =>
  send(o, 'POST', `/v1/workers/${id}/tasks/${taskId}/result`, body);

describe('registration', () => {
  it.each([
    [{ name: '' }, 'name is required, 1 to 253 characters'],
    [{ tasks: [] }, 'tasks must list 1 to 64 task names'],
    [{ capacity: 0 }, 'capacity must be between 1 and 1024'],
    [{ capacity: 1025 }, 'capacity must be between 1 and 1024'],
    [{ lifecycle: 'forever' }, 'lifecycle must be long-running or single-task'],
    [{ lifecycle: 'single-task', capacity: 2 }, 'single-task workers need capacity 1'],
    [{ tasks: ['Bad_Name'] }, 'tasks must be unique task names'],
    [{ tasks: ['a', 'a'] }, 'tasks must be unique task names'],
    [
      { protocolVersions: ['2.0'] },
      'protocolVersions offers no supported version (supported: 1.0, 1.1)',
    ],
  ])('rejects %j', async (patch, message) => {
    const o = new FakeOrchestrator();
    const { status, json } = await send(o, 'POST', '/v1/workers', {
      name: 'w',
      tasks: ['t'],
      capacity: 1,
      ...patch,
    });
    expect(status).toBe(400);
    expect(json).toEqual({ code: 'invalid_request', error: message });
  });

  it('records a valid scope on the registration and the worker', async () => {
    const o = new FakeOrchestrator();
    const scope = { namespace: 'shop', pipeline: 'orders.v2' };
    await register(o, { scope });
    expect(o.registrations()[0]?.scope).toEqual(scope);
    expect(o.workers()[0]?.scope).toEqual(scope);
  });

  it.each([
    [{ namespace: 'shop' }, 'scope needs namespace and pipeline'],
    [{ namespace: 'shop', pipeline: '' }, 'scope needs namespace and pipeline'],
    ['shop', 'scope needs namespace and pipeline'],
    [{ namespace: 'Shop', pipeline: 'orders' }, 'scope.namespace must be a DNS-1123 label'],
    [{ namespace: 'shop', pipeline: 'a_b' }, 'scope.pipeline must be a DNS-1123 subdomain'],
  ])('rejects the scope %j', async (scope, message) => {
    const o = new FakeOrchestrator();
    const { status, json } = await send(o, 'POST', '/v1/workers', {
      name: 'w',
      tasks: ['t'],
      scope,
    });
    expect(status).toBe(400);
    expect(json).toEqual({ code: 'invalid_request', error: message });
    expect(o.registrations()).toEqual([]);
  });

  it('advertises nine features of a default 1.1 session, ending in queue-scope', async () => {
    const o = new FakeOrchestrator();
    const { json } = await send(o, 'POST', '/v1/workers', {
      name: 'w',
      tasks: ['t'],
      protocolVersions: ['1.1'],
    });
    const features = json?.['features'] as string[];
    expect(features).toHaveLength(9);
    expect(features.at(-1)).toBe('queue-scope');
  });

  it('negotiates the highest common version and advertises the features of 1.1 only', async () => {
    const o = new FakeOrchestrator({ features: ['drain'] });
    const { json } = await send(o, 'POST', '/v1/workers', { name: 'w', tasks: ['t'] });
    expect(json).toMatchObject({ protocolVersion: '1.0', features: [] });
    const { json: v11 } = await send(o, 'POST', '/v1/workers', {
      name: 'w',
      tasks: ['t'],
      protocolVersions: ['1.0', '1.1'],
    });
    expect(v11).toMatchObject({ protocolVersion: '1.1', features: ['drain'] });
  });

  it('leaves out the negotiation fields when the orchestrator predates them', async () => {
    const o = new FakeOrchestrator({ protocolVersion: null });
    const { json } = await send(o, 'POST', '/v1/workers', { name: 'w', tasks: ['t'] });
    expect(json).not.toHaveProperty('protocolVersion');
    expect(json).not.toHaveProperty('features');
  });
});

describe('heartbeat', () => {
  it('answers 204 to a 1.0 session and the stop list to a 1.1 session', async () => {
    const o = new FakeOrchestrator();
    const old = await register(o, { protocolVersions: undefined });
    const current = await register(o);
    const stray = '00000000-0000-4000-8000-0000000000ff';
    expect(
      (await send(o, 'POST', `/v1/workers/${old}/heartbeat`, { activeTaskIds: [] })).status,
    ).toBe(204);
    const { status, json } = await send(o, 'POST', `/v1/workers/${current}/heartbeat`, {
      activeTaskIds: [stray],
    });
    expect(status).toBe(200);
    expect(json).toEqual({ stopTaskIds: [stray] });
  });

  it.each([
    [{}, 'activeTaskIds is required'],
    [{ activeTaskIds: ['nope'] }, 'activeTaskIds entries must be UUIDs'],
  ])('rejects %j', async (body, message) => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    const { status, json } = await send(o, 'POST', `/v1/workers/${id}/heartbeat`, body);
    expect(status).toBe(400);
    expect(json?.['error']).toBe(message);
  });

  it('answers 404 worker_not_found for an unknown worker', async () => {
    const o = new FakeOrchestrator();
    const { status, json } = await send(o, 'POST', '/v1/workers/nope/heartbeat', {
      activeTaskIds: [],
    });
    expect(status).toBe(404);
    expect(json?.['code']).toBe('worker_not_found');
  });
});

describe('polling', () => {
  it('holds a poll until a matching task is queued', async () => {
    const o = new FakeOrchestrator({ pollTimeoutSeconds: 30 });
    const id = await register(o);
    const pending = poll(o, id);
    await advance(5_000);
    o.enqueue({ name: 'other' });
    o.enqueue({ name: 't', input: { a: 1 } });
    const { json } = await pending;
    expect(json?.['tasks']).toMatchObject([
      { name: 't', input: { a: 1 }, attempt: 1, maxAttempts: 1 },
    ]);
  });

  it('answers an empty list when the hold ends', async () => {
    const o = new FakeOrchestrator({ pollTimeoutSeconds: 2 });
    const id = await register(o);
    const pending = poll(o, id);
    await advance(2_000);
    expect((await pending).json).toEqual({ tasks: [] });
  });

  it('never hands out more tasks than the worker capacity', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o, { capacity: 2 });
    for (let i = 0; i < 3; i++) o.enqueue({ name: 't' });
    expect((await poll(o, id)).json?.['tasks']).toHaveLength(2);
  });

  it('rejects with the abort reason when the caller cancels a held poll', async () => {
    const o = new FakeOrchestrator({ pollTimeoutSeconds: 30 });
    const id = await register(o);
    const controller = new AbortController();
    const pending = o
      .fetch(`${o.url}/v1/workers/${id}/poll`, { method: 'POST', signal: controller.signal })
      .catch((e: unknown) => e);
    await advance(1_000);
    const reason = new Error('stop');
    controller.abort(reason);
    expect(await pending).toBe(reason);
  });

  it('stops handing tasks to a draining worker', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    expect((await send(o, 'POST', `/v1/workers/${id}/drain`)).status).toBe(204);
    o.enqueue({ name: 't' });
    expect((await poll(o, id)).json).toEqual({ tasks: [] });
    expect(o.workers()[0]?.draining).toBe(true);
  });
});

describe('results', () => {
  async function claimed(
    options: FakeOrchestratorOptions = {},
    task: Record<string, unknown> = {},
  ) {
    const o = new FakeOrchestrator(options);
    const id = await register(o);
    const taskId = o.enqueue({ name: 't', ...task });
    await poll(o, id);
    return { o, id, taskId };
  }

  it.each([
    [{ status: 'failed' }, 'failed requires error.message'],
    [{ status: 'nope' }, 'status must be succeeded, failed or retry'],
    [
      { status: 'retry', retryAfterSeconds: 86_401 },
      'retryAfterSeconds must be between 0 and 86400',
    ],
    [
      { status: 'succeeded', output: 1, outputRef: 'tasks/x/output' },
      'outputRef does not belong to this task',
    ],
  ])('rejects %j', async (body, message) => {
    const { o, id, taskId } = await claimed();
    const { status, json } = await report(o, id, taskId, body);
    expect(status).toBe(400);
    expect(json?.['error']).toBe(message);
  });

  it('records a succeeded result without output as null and a retry with its defaults', async () => {
    const { o, id, taskId } = await claimed({}, { maxAttempts: 3 });
    expect((await report(o, id, taskId, { status: 'retry' })).status).toBe(204);
    expect(o.results()[0]).toMatchObject({
      status: 'retry',
      error: 'retry requested',
      retryable: true,
      countAttempt: true,
      pauseStage: false,
    });
    await advance(1);
    await poll(o, id);
    await report(o, id, taskId, { status: 'succeeded' });
    expect(o.results()[1]).toMatchObject({ status: 'succeeded', output: null });
  });

  it('gives a failed task another delivery while attempts remain', async () => {
    const { o, id, taskId } = await claimed({}, { maxAttempts: 2 });
    await report(o, id, taskId, { status: 'failed', error: { message: 'one' } });
    const second = (await poll(o, id)).json?.['tasks'] as { attempt: number }[];
    expect(second[0]?.attempt).toBe(2);
    await report(o, id, taskId, { status: 'failed', error: { message: 'two' } });
    await advance(2_000);
    expect(o.workers()).toHaveLength(1);
    const again = poll(o, id);
    await advance(2_000);
    expect((await again).json).toEqual({ tasks: [] });
  });

  it('does not redeliver a non-retryable failure and does not count an uncounted retry', async () => {
    const { o, id, taskId } = await claimed({}, { maxAttempts: 1 });
    await report(o, id, taskId, {
      status: 'retry',
      countAttempt: false,
      error: { message: 'later' },
    });
    const second = (await poll(o, id)).json?.['tasks'] as { attempt: number }[];
    expect(second[0]?.attempt).toBe(1);
    await report(o, id, taskId, { status: 'failed', retryable: false, error: { message: 'no' } });
    const pending = poll(o, id);
    await advance(2_000);
    expect((await pending).json).toEqual({ tasks: [] });
  });

  it('delays a retry by retryAfterSeconds', async () => {
    const { o, id, taskId } = await claimed({ pollTimeoutSeconds: 60 }, { maxAttempts: 2 });
    await report(o, id, taskId, { status: 'retry', retryAfterSeconds: 30 });
    const pending = poll(o, id);
    await advance(29_000);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await advance(0);
    expect(settled).toBe(false);
    await advance(1_000);
    expect((await pending).json?.['tasks']).toHaveLength(1);
  });

  it('answers 409 task_not_assigned for a task the worker does not hold', async () => {
    const { o, id } = await claimed();
    const { status, json } = await report(o, id, '00000000-0000-4000-8000-0000000000ff', {
      status: 'succeeded',
    });
    expect(status).toBe(409);
    expect(json?.['code']).toBe('task_not_assigned');
  });

  it('fails a delivery past its deadline with a timeout and stops listing it', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    const taskId = o.enqueue({ name: 't', deadline: new Date(Date.now() + 2_000) });
    const first = (await poll(o, id)).json?.['tasks'] as { deadline?: string }[];
    expect(first[0]?.deadline).toBeDefined();
    await advance(2_500);
    const heartbeat = await send(o, 'POST', `/v1/workers/${id}/heartbeat`, {
      activeTaskIds: [taskId],
    });
    expect(heartbeat.json).toEqual({ stopTaskIds: [taskId] });
    expect((await report(o, id, taskId, { status: 'succeeded' })).status).toBe(409);
  });

  it('gives a task a fresh deadline on every delivery', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    o.enqueue({ name: 't', maxAttempts: 3, deadline: new Date(Date.now() + 2_000) });
    await poll(o, id);
    await advance(2_500); // times out and is queued again
    const again = (await poll(o, id)).json?.['tasks'] as { deadline: string; attempt: number }[];
    expect(again[0]?.attempt).toBe(2);
    expect(new Date(again[0]?.deadline ?? '').getTime()).toBe(Date.now() + 2_000);
  });

  it('returns the assigned tasks to the queue when the worker deregisters, without using an attempt', async () => {
    const { o, id } = await claimed();
    expect((await send(o, 'DELETE', `/v1/workers/${id}`)).status).toBe(204);
    const next = await register(o);
    const redelivered = (await poll(o, next)).json?.['tasks'] as { attempt: number }[];
    expect(redelivered[0]?.attempt).toBe(1);
  });

  it('fails a task whose worker was lost often enough', async () => {
    const o = new FakeOrchestrator({ workerTimeoutSeconds: 5 });
    const id = await register(o);
    o.enqueue({ name: 't', maxAttempts: 1 });
    await poll(o, id);
    await advance(6_000);
    const heartbeat = await send(o, 'POST', `/v1/workers/${id}/heartbeat`, { activeTaskIds: [] });
    expect(heartbeat.status).toBe(200);
    const next = await register(o);
    expect((await poll(o, next)).json?.['tasks']).toHaveLength(1); // released and queued, attempt 1 < max(1, 3)
  });

  it('stores an uploaded output and resolves the reference in the recorded result', async () => {
    const { o, id, taskId } = await claimed({ maxPayloadBytes: 100 });
    const put = await o.fetch(`${o.url}/v1/workers/${id}/tasks/${taskId}/output`, {
      method: 'PUT',
      body: '{"big":true}',
    });
    expect(put.status).toBe(201);
    await report(o, id, taskId, { status: 'succeeded', outputRef: `tasks/${taskId}/output` });
    expect(o.results()[0]).toMatchObject({
      outputRef: `tasks/${taskId}/output`,
      output: { big: true },
    });
  });

  it('refuses an upload without payload storage and a body over the cap', async () => {
    const { o, id, taskId } = await claimed({ maxInlineBytes: 100 });
    const put = await o.fetch(`${o.url}/v1/workers/${id}/tasks/${taskId}/output`, {
      method: 'PUT',
      body: '{}',
    });
    expect(put.status).toBe(413);
    const big = await report(o, id, taskId, {
      status: 'failed',
      error: { message: 'x'.repeat(100) },
    });
    expect(big.status).toBe(413);
  });
});

describe('administration', () => {
  it('failNext answers the status for the next n matching requests only', async () => {
    const o = new FakeOrchestrator();
    o.failNext('POST', '/v1/workers', 1, 503);
    expect((await send(o, 'POST', '/v1/workers', { name: 'w', tasks: ['t'] })).status).toBe(503);
    expect((await send(o, 'POST', '/v1/workers', { name: 'w', tasks: ['t'] })).status).toBe(201);
    expect(o.requests().map((r) => r.method + ' ' + r.path)).toEqual([
      'POST /v1/workers',
      'POST /v1/workers',
    ]);
  });

  it.each([
    ['POST', '/v1/workers/w/poll', 503, undefined, 'shutting_down', '1'],
    ['POST', '/v1/workers/w/heartbeat', 503, undefined, 'unavailable', '5'],
    ['POST', '/v1/workers', 429, undefined, 'rate_limited', '1'],
    ['POST', '/v1/workers', 503, { retryAfterSeconds: 7 }, 'unavailable', '7'],
    ['POST', '/v1/workers', 503, { retryAfterSeconds: null }, 'unavailable', null],
    ['POST', '/v1/workers', 401, undefined, 'unauthenticated', null],
  ])(
    'failNext %s %s %i %j answers code %s with Retry-After %j',
    async (method, path, status, options, code, header) => {
      const o = new FakeOrchestrator();
      o.failNext(method, path.slice(path.lastIndexOf('/')), 1, status, options);
      const answer = await send(o, method, path, {});
      expect(answer.status).toBe(status);
      expect(answer.json?.['code']).toBe(code);
      expect(answer.retryAfter).toBe(header);
    },
  );

  it('forgetWorkers makes every worker unknown and queues its tasks again', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    o.enqueue({ name: 't' });
    await poll(o, id);
    o.forgetWorkers();
    expect((await poll(o, id)).status).toBe(404);
    const next = await register(o);
    expect((await poll(o, next)).json?.['tasks']).toHaveLength(1);
  });

  it('waitResults resolves once the result arrives and rejects when its signal aborts', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    const taskId = o.enqueue({ name: 't' });
    await poll(o, id);
    const waiting = o.waitResults(1);
    await report(o, id, taskId, { status: 'succeeded', output: 7 });
    expect((await waiting)[0]?.output).toBe(7);

    const controller = new AbortController();
    const never = o.waitResults(2, controller.signal).catch((e: unknown) => e);
    controller.abort(new Error('too slow'));
    expect(((await never) as Error).message).toBe('testing: waiting for 2 results: too slow');
  });

  it('waitChange resolves only once something changed, and taskInfo follows the task', async () => {
    const o = new FakeOrchestrator();
    let changed = false;
    void o.waitChange().then(() => {
      changed = true;
    });
    await advance(100);
    expect(changed).toBe(false);
    const taskId = o.enqueue({ name: 't' });
    await advance(0);
    expect(changed).toBe(true);
    expect(o.taskInfo(taskId)).toEqual({ name: 't', state: 'queued', deliveries: 0, error: '' });
    expect(o.taskInfo('unknown')).toBeUndefined();

    const controller = new AbortController();
    const waiting = o.waitChange(controller.signal).catch((e: unknown) => e);
    const reason = new Error('enough');
    controller.abort(reason);
    expect(await waiting).toBe(reason);
  });

  it('stop cancels an assigned task so that the next heartbeat names it', async () => {
    const o = new FakeOrchestrator();
    const id = await register(o);
    const taskId = o.enqueue({ name: 't' });
    await poll(o, id);
    o.stop(taskId);
    const heartbeat = await send(o, 'POST', `/v1/workers/${id}/heartbeat`, {
      activeTaskIds: [taskId],
    });
    expect(heartbeat.json).toEqual({ stopTaskIds: [taskId] });
  });
});
