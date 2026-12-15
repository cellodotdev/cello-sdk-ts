import { describe, expect, it } from 'vitest';
import { scheduleProblem } from './cron.js';

describe('scheduleProblem', () => {
  it.each([
    '* * * * *',
    '0 0 * * *',
    '*/15 * * * *',
    '0 9-17 * * 1-5',
    '0 0 1,15 * *',
    '30 4 * JAN,JUN SUN',
    '30 4 * jan,jun sun',
    '0 0 ? * *',
    '5/10 * * * *',
    '0 */2 * * *',
    '0 0 * * 0-6/2',
  ])('accepts %j', (expr) => {
    expect(scheduleProblem(expr)).toBeUndefined();
  });

  it.each([
    ['', '5 space-separated fields'],
    ['*/3 * * *', '5 space-separated fields'],
    ['* * * * * *', '5 space-separated fields'],
    ['@hourly', 'is not allowed'],
    ['@every 1h', 'is not allowed'],
    ['TZ=UTC * * * * *', 'time zone'],
    ['CRON_TZ=UTC * * * * *', 'time zone'],
    ['60 * * * *', 'minute field: "60"'],
    ['* 24 * * *', 'hour field: "24"'],
    ['* * 0 * *', 'day of month field: "0"'],
    ['* * * 13 *', 'month field: "13"'],
    ['* * * * 7', 'day of week field: "7"'],
    ['*/0 * * * *', 'minute field: "*/0"'],
    ['a * * * *', 'minute field: "a"'],
    ['* * * FOO *', 'month field: "FOO"'],
    ['1,,2 * * * *', 'minute field: ""'],
    ['5-1 * * * *', 'minute field: "5-1"'],
    ['*/5/2 * * * *', 'minute field: "*/5/2"'],
    ['1-2-3 * * * *', 'minute field: "1-2-3"'],
    ['* * * * MON-SUN', 'day of week field: "MON-SUN" runs backwards'],
  ])('rejects %j', (expr, problem) => {
    expect(scheduleProblem(expr)).toContain(problem);
  });

  it('says what is wrong with a field', () => {
    expect(scheduleProblem('60 * * * *')).toBe('cron: minute field: "60" is outside 0 to 59');
    expect(scheduleProblem('a * * * *')).toBe(
      'cron: minute field: "a" is neither a number nor a name',
    );
    expect(scheduleProblem('*/0 * * * *')).toBe('cron: minute field: "*/0" has an invalid step');
  });
});
