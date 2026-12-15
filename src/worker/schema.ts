import type { StandardSchemaV1 } from './standard-schema.js';

/**
 * Validates and may transform a value: a Standard Schema (zod, valibot, arktype, …) or a plain
 * function that returns the validated value and throws for an invalid one.
 */
export type Schema<T> = StandardSchemaV1<unknown, T> | ((value: unknown) => T | Promise<T>);

/** The validated type of a {@link Schema}. */
export type InferSchema<S> =
  S extends StandardSchemaV1<unknown, infer T>
    ? T
    : S extends (value: unknown) => infer R
      ? Awaited<R>
      : never;

function formatIssue(issue: StandardSchemaV1.Issue): string {
  const path = (issue.path ?? [])
    .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
    .join('.');
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

function isStandard(schema: Schema<unknown>): schema is StandardSchemaV1<unknown, unknown> {
  return '~standard' in schema;
}

/** Runs `schema` over `value`: the validated value, or the issues as one line of text. */
export async function validateValue<T>(
  schema: Schema<T>,
  value: unknown,
): Promise<{ value: T } | { issues: string }> {
  if (isStandard(schema)) {
    const result = await schema['~standard'].validate(value);
    if (result.issues !== undefined) {
      return { issues: result.issues.map(formatIssue).join('; ') };
    }
    return { value: result.value };
  }
  try {
    return { value: await schema(value) };
  } catch (error) {
    return { issues: error instanceof Error ? error.message : String(error) };
  }
}
