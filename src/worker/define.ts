import type { Logger } from '../logger.js';
import { NonRetryableError } from './outcome.js';
import { type Schema, validateValue } from './schema.js';
import type { Task } from './task.js';

/** What a handler receives besides its input. */
export interface TaskContext {
  readonly task: Task;
  /** Aborts when the task must stop; `signal.reason` says why. */
  readonly signal: AbortSignal;
  readonly logger: Logger;
}

/** Runs one task. Delivery is at-least-once, so handlers must be idempotent. */
export type TaskHandler<In, Out> = (input: In, ctx: TaskContext) => Out | Promise<Out>;

/** A task: its name, the handler that runs it and, optionally, schemas for its input and output. */
export interface TaskDefinition<In = unknown, Out = unknown> {
  /** The task name the handler serves. */
  readonly name: string;
  /**
   * Validates, and may transform, the task input before the handler runs. Invalid input fails the
   * task without retry and the handler is not called.
   */
  readonly input?: Schema<In>;
  /** Validates, and may transform, the handler's result. An invalid output fails the task without retry. */
  readonly output?: Schema<Out>;
  readonly handler: TaskHandler<In, Out>;
}

/**
 * Declares a task; the definition is what {@link Worker.register} binds. `In` is inferred from
 * `input`, `Out` from `output` or the handler's return type.
 *
 * @example
 * ```ts
 * const greet = defineTask({
 *   name: 'greet',
 *   input: z.object({ name: z.string().min(1) }),
 *   output: z.object({ greeting: z.string() }),
 *   handler: ({ name }) => ({ greeting: `hello ${name}` }),
 * });
 * ```
 */
export function defineTask<In = unknown, Out = unknown>(
  definition: TaskDefinition<In, Out>,
): TaskDefinition<In, Out> {
  return definition;
}

/** Runs the definition for one task: validate the input, call the handler, validate the output. */
export async function runDefinition(
  definition: TaskDefinition<unknown, unknown>,
  ctx: TaskContext,
): Promise<unknown> {
  let input = ctx.task.input;
  if (definition.input !== undefined) {
    const result = await validateValue(definition.input, input);
    if ('issues' in result) throw new NonRetryableError(`invalid input: ${result.issues}`);
    input = result.value;
  }
  const output = await definition.handler(input, ctx);
  if (definition.output === undefined) return output;
  const result = await validateValue(definition.output, output);
  if ('issues' in result) throw new NonRetryableError(`invalid output: ${result.issues}`);
  return result.value;
}
