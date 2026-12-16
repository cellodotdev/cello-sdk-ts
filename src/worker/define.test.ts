import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { type TaskDefinition, type WorkerOptions, defineTask } from '../index.js';
import { FakeOrchestrator } from '../testing/orchestrator.js';
import type { TaskResult } from '../testing/task.js';
import { captureLogger, startWorker, until, useFakeClock } from './session.fixture.js';
import { type ValidationFailure, validateValue } from './schema.js';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

async function resultOf<In, Out>(
  definition: TaskDefinition<In, Out>,
  input: unknown,
  options: WorkerOptions = {},
): Promise<TaskResult> {
  const orchestrator = new FakeOrchestrator();
  orchestrator.enqueue({ name: definition.name, input });
  const started = startWorker(orchestrator, options, (w) => w.register(definition));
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
    expect(result.error).toMatch(/^task welcome: invalid input: 1 issue: \* \(invalid_type\)$/);
    expect(calls).toEqual([]);
  });

  describe('task data', () => {
    const sentinel = 'SENTINEL-4F2A';
    const roleTask = (extra: { reportValidationMessages?: boolean } = {}) =>
      defineTask({
        name: 'role',
        input: z.object({ role: z.enum(['admin']) }),
        handler: () => 'ok',
        ...extra,
      });

    it('keeps the data out of the reported summary', async () => {
      const result = await resultOf(roleTask(), { role: sentinel });
      expect(result).toMatchObject({ status: 'failed', retryable: false });
      expect(result.error).toMatch(/^task role: invalid input: 1 issue/);
      expect(result.error).not.toContain('SENTINEL');
    });

    it('keeps a record key of the data out of the summary', async () => {
      const task = defineTask({
        name: 'map',
        input: z.record(z.string(), z.string()),
        handler: () => 'ok',
      });
      const result = await resultOf(task, { [sentinel]: 1 });
      expect(result.status).toBe('failed');
      expect(result.error).not.toContain('SENTINEL');
    });

    it('names only the class of an error a plain validator threw', async () => {
      const task = defineTask({
        name: 'plain',
        input: () => {
          throw new Error(`bad ${sentinel}`);
        },
        handler: () => 'ok',
      });
      const result = await resultOf(task, 1);
      expect(result.error).toBe('task plain: invalid input: the validator threw Error');
    });

    it('reports the validator messages when the task opts in', async () => {
      const result = await resultOf(roleTask({ reportValidationMessages: true }), {
        role: sentinel,
      });
      expect(result.error).toMatch(/^task role: invalid input: role: /);
    });

    it('logs the validator messages as a warning', async () => {
      const { logger, records } = captureLogger();
      await resultOf(roleTask(), { role: sentinel }, { logger });
      const warning = records.find((r) => r.level === 'warn' && r.msg === 'invalid input');
      expect(warning?.fields['issues']).toMatch(/^role: /);
    });

    it('names a result that is circular through a property without printing it', async () => {
      const task = defineTask({
        name: 'cycle',
        handler: () => {
          const output: Record<string, unknown> = {};
          output[sentinel] = output;
          return output;
        },
      });
      const result = await resultOf(task, null);
      expect(result.error).toBe("encode output: the handler's result is not JSON (TypeError)");
    });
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
      error: 'task positive: invalid input: the validator threw Error',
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
    expect(result.error).toMatch(/^task wrong: invalid output: 1 issue: \* \(invalid_type\)$/);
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
  it('joins the issues of a Standard Schema with their paths in the detail', async () => {
    const schema = z.object({ user: z.object({ id: z.string() }), tags: z.array(z.string()) });
    const result = await validateValue(schema, { user: { id: 1 }, tags: ['a', 2] });
    expect(result).toHaveProperty('failure');
    const { failure } = result as { failure: ValidationFailure };
    expect(failure.detail).toMatch(/^user\.id: .*; tags\.1: /);
    expect(failure.summary).toBe('2 issues: *.* (invalid_type); *.[1] (invalid_type)');
  });

  it('lists at most five issues in the summary', async () => {
    const schema = z.array(z.string());
    const result = await validateValue(schema, [1, 2, 3, 4, 5, 6, 7]);
    const { failure } = result as { failure: ValidationFailure };
    expect(failure.summary).toBe(
      '7 issues: [0] (invalid_type); [1] (invalid_type); [2] (invalid_type); [3] (invalid_type); [4] (invalid_type); and 2 more',
    );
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
    expect(await validateValue(schema, null)).toEqual({
      failure: {
        detail: 'a.0.Symbol(s): bad; top',
        summary: '2 issues: *.[0].*; (root)',
      },
    });
  });

  it('reports a code only when it is a short identifier', async () => {
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: () => ({
          issues: [
            { message: 'm', code: 'too_small' },
            { message: 'm', kind: 'literal' },
            { message: 'm', code: 'Quote: SENTINEL' },
            { message: 'm', code: 7 },
          ],
        }),
      },
    };
    const result = await validateValue(schema, null);
    expect((result as { failure: ValidationFailure }).failure.summary).toBe(
      '4 issues: (root) (too_small); (root) (literal); (root); (root)',
    );
  });

  it('accepts an asynchronous validator', async () => {
    expect(await validateValue((v: unknown) => Promise.resolve(v), 3)).toEqual({ value: 3 });
  });
});
