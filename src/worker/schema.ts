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

/** The library's machine code of an issue, when it is a short identifier and so cannot be data. */
const issueCodePattern = /^[a-z][a-z0-9_]{0,39}$/;
const maxSummarizedIssues = 5;

function issueCode(issue: StandardSchemaV1.Issue): string | undefined {
  const code = 'code' in issue && typeof issue.code === 'string' ? issue.code : undefined;
  const kind = 'kind' in issue && typeof issue.kind === 'string' ? issue.kind : undefined;
  const text = code ?? kind;
  return text !== undefined && issueCodePattern.test(text) ? text : undefined;
}

/**
 * One issue without anything that could come from the data. Standard Schema cannot tell a schema
 * property name from a key that came from the data (a record key), so a string key is never
 * printed: the path shows only its shape, `[n]` for an index and `*` for a key.
 */
function summarizeIssue(issue: StandardSchemaV1.Issue): string {
  const shape = (issue.path ?? []).map((segment) => {
    const key = typeof segment === 'object' ? segment.key : segment;
    return typeof key === 'number' ? `[${key}]` : '*';
  });
  const code = issueCode(issue);
  return `${shape.length === 0 ? '(root)' : shape.join('.')}${code === undefined ? '' : ` (${code})`}`;
}

function summarizeIssues(issues: ReadonlyArray<StandardSchemaV1.Issue>): string {
  const count = `${issues.length} ${issues.length === 1 ? 'issue' : 'issues'}`;
  const shown = issues.slice(0, maxSummarizedIssues).map(summarizeIssue).join('; ');
  const more =
    issues.length > maxSummarizedIssues ? `; and ${issues.length - maxSummarizedIssues} more` : '';
  return `${count}: ${shown}${more}`;
}

function isStandard(schema: Schema<unknown>): schema is StandardSchemaV1<unknown, unknown> {
  return '~standard' in schema;
}

/**
 * Why a value is invalid. `summary` is safe to report: it holds no text of the validator and no
 * key of the data. `detail` is the validator's own text, which can quote the data.
 */
export interface ValidationFailure {
  summary: string;
  detail: string;
}

/** Runs `schema` over `value`: the validated value, or the failure. */
export async function validateValue<T>(
  schema: Schema<T>,
  value: unknown,
): Promise<{ value: T } | { failure: ValidationFailure }> {
  if (isStandard(schema)) {
    const result = await schema['~standard'].validate(value);
    if (result.issues !== undefined) {
      return {
        failure: {
          summary: summarizeIssues(result.issues),
          detail: result.issues.map(formatIssue).join('; '),
        },
      };
    }
    return { value: result.value };
  }
  try {
    return { value: await schema(value) };
  } catch (error) {
    return {
      failure: {
        summary:
          error instanceof Error
            ? `the validator threw ${error.constructor.name}`
            : 'the validator threw a non-Error value',
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
