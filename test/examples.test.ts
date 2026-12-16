import { describe, expect, it } from 'vitest';
import { Client } from '@cellodotdev/cello-sdk';
import { renderPipelines } from '@cellodotdev/cello-sdk/pipeline';
import { assertFailed, assertSucceeded, runTask } from '@cellodotdev/cello-sdk/testing';
import { triggerWelcome } from '../examples/client/trigger.ts';
import { greet } from '../examples/hello/greet.ts';
import { pipelines } from '../examples/pipelines/pipelines.ts';
import { shout } from '../examples/single-task/shout.ts';

describe('examples', () => {
  it('renders the example pipelines to the checked-in manifest', async () => {
    await expect(renderPipelines(pipelines)).toMatchFileSnapshot(
      './testdata/example-pipelines.yaml',
    );
  });

  it('runs the hello worker task', async () => {
    const result = await runTask(greet, { input: { name: 'ada' } });
    expect(assertSucceeded(result)).toEqual({ greeting: 'hello ada' });
    assertFailed(await runTask(greet, { input: { name: '' } }), { retryable: false });
  });

  it('runs the single-task worker task', async () => {
    const result = await runTask(shout, { input: { text: 'hello' } });
    expect(assertSucceeded(result)).toEqual({ text: 'HELLO' });
  });

  it('triggers and waits for a run', async () => {
    const calls: string[] = [];
    const run = (state: string) => ({
      id: '00000000-0000-4000-8000-000000000001',
      namespace: 'default',
      pipeline: 'welcome',
      state,
      stage: 'greet',
      stageIndex: 0,
      stageCount: 1,
      failedTasks: 0,
      priority: 0,
      startedAt: '2026-12-06T10:00:00Z',
      stages: [],
    });
    const stub = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      if (init?.method === 'POST') {
        expect(new Headers(init.headers).get('idempotency-key')).toBe('welcome-u1');
        expect(init.body).toBe('{"input":{"userId":"u1"}}');
        return Promise.resolve(Response.json(run('running'), { status: 201 }));
      }
      return Promise.resolve(Response.json(run('succeeded')));
    }) as typeof fetch;
    const client = new Client({
      baseUrl: 'http://orchestrator.test',
      fetch: stub,
      credentials: null,
    });

    expect(await triggerWelcome(client, 'u1')).toBe(true);
    expect(calls).toEqual([
      'POST /v1/pipelines/default/welcome/runs',
      'GET /v1/runs/00000000-0000-4000-8000-000000000001',
    ]);
  });
});
