import { describe, expect, it } from 'vitest';
import { parseDuration } from './duration.js';

describe('parseDuration', () => {
  it.each([
    ['0', 0],
    ['+0', 0],
    ['-0', 0],
    ['1s', 1],
    ['30s', 30],
    ['5m', 300],
    ['1h30m', 5400],
    ['1h2m3s', 3723],
    ['1.5s', 1.5],
    ['.5s', 0.5],
    ['2.h', 7200],
    ['90m', 5400],
    ['500ms', 0.5],
    ['1500us', 0.0015],
    ['1500µs', 0.0015],
    ['1500μs', 0.0015],
    ['3ns', 3e-9],
    ['-5s', -5],
    ['+5s', 5],
  ])('parses %j as %d seconds', (text, seconds) => {
    expect(parseDuration(text)).toBeCloseTo(seconds, 12);
  });

  it.each([
    '',
    ' ',
    '5',
    '5x',
    's',
    '.s',
    '1..5s',
    '1s 2s',
    '1 s',
    '1S',
    '1d',
    '--5s',
    '5s-',
    'abc',
  ])('rejects %j', (text) => {
    expect(parseDuration(text)).toBeUndefined();
  });
});
