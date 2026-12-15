// The five fields of a standard cron expression. Bounds and names match robfig/cron's standard
// parser, which cello uses.

interface CronField {
  name: string;
  min: number;
  max: number;
  /** In value order; empty when the field takes numbers only. */
  names: string[];
  /** The value of the first name. */
  first: number;
}

const cronFields: CronField[] = [
  { name: 'minute', min: 0, max: 59, names: [], first: 0 },
  { name: 'hour', min: 0, max: 23, names: [], first: 0 },
  { name: 'day of month', min: 1, max: 31, names: [], first: 0 },
  {
    name: 'month',
    min: 1,
    max: 12,
    names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
    first: 1,
  },
  {
    name: 'day of week',
    min: 0,
    max: 6,
    names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
    first: 0,
  },
];

const digits = /^\d+$/;

function isPositiveNumber(text: string): boolean {
  return digits.test(text) && Number(text) >= 1;
}

/** A number or name within the field's bounds, or the problem with it. */
function value(field: CronField, text: string): number | string {
  let n: number | undefined;
  if (digits.test(text)) {
    n = Number(text);
  } else {
    const index = field.names.findIndex((name) => name.toLowerCase() === text.toLowerCase());
    if (index >= 0) n = field.first + index;
  }
  if (n === undefined) return 'is neither a number nor a name';
  if (n < field.min || n > field.max) return `is outside ${field.min} to ${field.max}`;
  return n;
}

/** Splits `text` at the first `separator`; `after` is `undefined` when there is none. */
function cut(text: string, separator: string): { before: string; after: string | undefined } {
  const index = text.indexOf(separator);
  if (index < 0) return { before: text, after: undefined };
  return { before: text.slice(0, index), after: text.slice(index + separator.length) };
}

/** The problem with one comma-separated item, or `undefined` when it is valid. */
function itemProblem(field: CronField, item: string): string | undefined {
  const { before: range, after: step } = cut(item, '/');
  if (step !== undefined && !isPositiveNumber(step)) return 'has an invalid step';
  if (range === '*' || range === '?') return undefined;
  const { before: low, after: high } = cut(range, '-');
  const start = value(field, low);
  if (typeof start === 'string') return start;
  let end = start;
  if (high !== undefined) {
    const parsed = value(field, high);
    if (typeof parsed === 'string') return parsed;
    end = parsed;
  } else if (step !== undefined) {
    end = field.max; // "n/step" means "n-max/step", as in robfig/cron
  }
  return start > end ? 'runs backwards' : undefined;
}

/**
 * Checks a schedule: five space-separated cron fields (minute, hour, day of month, month, day of
 * week). Each field is a comma list of items: `*`, `?`, `n`, `a-b`, optionally with `/step` after
 * `*`, `n` or `a-b`. Names (`JAN`, `MON`, …) are case insensitive. Descriptors such as `@hourly`
 * and time zone prefixes are rejected: the schedule must mean the same thing wherever the
 * manifest is applied, and the schedule is always UTC. Returns the problem, or `undefined` when
 * the schedule is valid.
 */
export function scheduleProblem(expr: string): string | undefined {
  if (expr.startsWith('@')) {
    return `cron: descriptor ${JSON.stringify(expr)} is not allowed; write the five fields`;
  }
  if (expr.startsWith('TZ=') || expr.startsWith('CRON_TZ=')) {
    return 'cron: time zone prefixes are not allowed; schedules are UTC';
  }
  const fields = expr.split(' ');
  if (fields.length !== cronFields.length) {
    return `cron: want ${cronFields.length} space-separated fields, got ${fields.length}`;
  }
  for (const [index, field] of cronFields.entries()) {
    for (const item of (fields[index] ?? '').split(',')) {
      const problem = itemProblem(field, item);
      if (problem !== undefined) {
        return `cron: ${field.name} field: ${JSON.stringify(item)} ${problem}`;
      }
    }
  }
  return undefined;
}
