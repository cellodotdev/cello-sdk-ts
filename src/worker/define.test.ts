import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { type TaskDefinition, defineTask } from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import type { TaskResult } from '../testing/task.js';
import { startWorker, until, useFakeClock } from './session.fixture.js';
import { validateValue } from './schema.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

async function resultOf<In, Out>(
  definition: TaskDefinition<In, Out>,
  input: unknown,
): Promise<TaskResult> {
  const orchestrator = new FakeOrchestrator();
  orchestrator.enqueue({ name: definition.name, input });
  const started = startWorker(orchestrator, {}, (w) => w.register(definition));
  await until(() => orchestrator.results().length === 1);
  await started.stop();
  return orchestrator.results()[0] as TaskResult;
}

describe('typed definitions', () => {
  it('infers the input and output types from the schemas', () => {
    const task = defineTask({
      name: 'welcome',
      input: z.object({ userId: z.string() }),
      output: z.object({ greeting: z.string() }),
      handler: (input) => {
        expectTypeOf(input).toEqualTypeOf<{ userId: string }>();
        // @ts-expect-error the input has no `name`
        void input.name;
        return { greeting: `hello ${input.userId}` };
      },
    });
    expectTypeOf(task.handler).parameter(0).toEqualTypeOf<{ userId: string }>();
    expectTypeOf(task.handler).returns.toEqualTypeOf<
      { greeting: string } | Promise<{ greeting: string }>
    >();
  });

  it('infers the types from plain validator functions', () => {
    const parseCount = (value: unknown): number => {
      if (typeof value !== 'number') throw new Error('not a number');
      return value;
    };
    defineTask({
      name: 'count',
      input: parseCount,
      handler: (input) => {
        expectTypeOf(input).toEqualTypeOf<number>();
        return input + 1;
      },
    });
  });

  it('takes the output type from the handler without an output schema', () => {
    const task = defineTask({ name: 'plain', handler: () => Promise.resolve(42) });
    expectTypeOf(task).toEqualTypeOf<ReturnType<typeof defineTask<unknown, number>>>();
  });
});

describe('input validation', () => {
  const welcome = (calls: unknown[]) =>
    defineTask({
      name: 'welcome',
      input: z.object({ userId: z.string(), plan: z.string().default('free') }),
      handler: (input) => {
        calls.push(input);
        return `welcome ${input.userId} (${input.plan})`;
      },
    });

  it('passes the validated, transformed input to the handler', async () => {
    const calls: unknown[] = [];
    const result = await resultOf(welcome(calls), { userId: 'u1' });
    expect(result).toMatchObject({ status: 'succeeded', output: 'welcome u1 (free)' });
    expect(calls).toEqual([{ userId: 'u1', plan: 'free' }]);
  });

  it('fails invalid input without retry and does not call the handler', async () => {
    const calls: unknown[] = [];
    const result = await resultOf(welcome(calls), { userId: 7 });
    expect(result).toMatchObject({ status: 'failed', retryable: false });
    expect(result.error).toMatch(/^invalid input: userId: /);
    expect(calls).toEqual([]);
  });

  it('works with a plain function validator', async () => {
    const calls: unknown[] = [];
    const task = defineTask({
      name: 'positive',
      input: (value: unknown) => {
        if (typeof value !== 'number' || value <= 0) throw new Error('must be a positive number');
        return value;
      },
      handler: (input) => {
        calls.push(input);
        return input * 2;
      },
    });
    expect(await resultOf(task, 21)).toMatchObject({ status: 'succeeded', output: 42 });
    const bad = await resultOf(task, -1);
    expect(bad).toMatchObject({
      status: 'failed',
      retryable: false,
      error: 'invalid input: must be a positive number',
    });
    expect(calls).toEqual([21]);
  });
});

describe('output validation', () => {
  it('never reports an invalid output as succeeded', async () => {
    const task = defineTask({
      name: 'wrong',
      output: z.object({ ok: z.boolean() }),
      handler: () => ({ ok: 'yes' }) as unknown as { ok: boolean },
    });
    const result = await resultOf(task, null);
    expect(result).toMatchObject({ status: 'failed', retryable: false });
    expect(result.error).toMatch(/^invalid output: ok: /);
  });

  it('reports the validated, transformed output', async () => {
    const task = defineTask({
      name: 'trim',
      output: (value: unknown) => String(value).trim(),
      handler: () => '  padded  ',
    });
    expect(await resultOf(task, null)).toMatchObject({ status: 'succeeded', output: 'padded' });
  });
});

describe('validateValue', () => {
  it('joins the issues of a Standard Schema with their paths', async () => {
    const schema = z.object({ user: z.object({ id: z.string() }), tags: z.array(z.string()) });
    const result = await validateValue(schema, { user: { id: 1 }, tags: ['a', 2] });
    expect(result).toHaveProperty('issues');
    const { issues } = result as { issues: string };
    expect(issues).toMatch(/^user\.id: .*; tags\.1: /);
  });

  it('reads path segments that are objects and symbols', async () => {
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: () => ({
          issues: [{ message: 'bad', path: [{ key: 'a' }, 0, Symbol('s')] }, { message: 'top' }],
        }),
      },
    };
    expect(await validateValue(schema, null)).toEqual({ issues: 'a.0.Symbol(s): bad; top' });
  });

  it('accepts an asynchronous validator', async () => {
    expect(await validateValue((v: unknown) => Promise.resolve(v), 3)).toEqual({ value: 3 });
  });
});
