import type { Logger } from '../logger.js';
import { NonRetryableError } from './outcome.js';
import { type Schema, type ValidationFailure, validateValue } from './schema.js';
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
  /**
   * Reports the validator's own messages and paths instead of the summary. They can quote the
   * task's data, and the reported message is stored with the run and shown to everyone who may
   * read it: set it only for a schema whose messages and keys cannot. Default `false`.
   */
  readonly reportValidationMessages?: boolean;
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
    if ('failure' in result) throw invalidValue(definition, ctx, 'input', result.failure);
    input = result.value;
  }
  const output = await definition.handler(input, ctx);
  if (definition.output === undefined) return output;
  const result = await validateValue(definition.output, output);
  if ('failure' in result) throw invalidValue(definition, ctx, 'output', result.failure);
  return result.value;
}

/**
 * The error of an invalid value. The validator's text goes to the log; the reported message
 * carries only the summary unless the definition opts in, because the message is stored with the
 * run and shown to everyone who may read it.
 */
function invalidValue(
  definition: TaskDefinition<unknown, unknown>,
  ctx: TaskContext,
  side: 'input' | 'output',
  failure: ValidationFailure,
): NonRetryableError {
  ctx.logger.warn(`invalid ${side}`, { issues: failure.detail });
  const text = definition.reportValidationMessages === true ? failure.detail : failure.summary;
  return new NonRetryableError(`task ${definition.name}: invalid ${side}: ${text}`);
}
