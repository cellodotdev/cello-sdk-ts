import { describe, expect, it } from 'vitest';
import { type Mapping, put, putUser, quote, writeDocument } from './yaml.js';

describe('quote', () => {
  it.each([
    ['yes', '"yes"'],
    ['a"b', '"a\\"b"'],
    ['back\\slash', '"back\\\\slash"'],
    ['line\nbreak', '"line\\nbreak"'],
    ['tab\there', '"tab\\there"'],
    ['\u0000', '"\\u0000"'],
    ['\u007f', '"\\u007f"'],
    ['\u0085', '"\\u0085"'],
    ['\u009f', '"\\u009f"'],
    ['\u00a0', '"\u00a0"'], // not a control character: written as is
    ['\u2028\u2029', '"\\u2028\\u2029"'],
    ['\ufeff', '"\\ufeff"'],
    ['\ufffe\uffff', '"\\ufffe\\uffff"'], // well-formed, but not characters YAML accepts
    ['<&>', '"<&>"'],
    ['😀', '"😀"'],
    ['', '""'],
  ])('quotes %j as %s', (input, want) => {
    expect(quote(input)).toBe(want);
  });

  it('rejects a lone surrogate', () => {
    expect(() => quote('a\ud800')).toThrow('string is not well-formed UTF-16');
  });
});

describe('writeDocument', () => {
  it('writes block style with two-space indentation and quoted strings, skipping empty containers', () => {
    const doc: Mapping = [];
    put(doc, 'text', 'x: y');
    put(doc, 'count', 3);
    put(doc, 'flag', true);
    put(doc, 'empty', []);
    const nested: Mapping = [];
    put(nested, 'a', 'b');
    put(nested, 'list', ['one', 'two']);
    put(doc, 'nested', nested);
    const item: Mapping = [];
    put(item, 'name', 'first');
    put(
      item,
      'deep',
      [['inner']].map(() => {
        const m: Mapping = [];
        put(m, 'k', 'v');
        return m;
      }),
    );
    put(doc, 'items', [item]);
    expect(writeDocument(doc)).toBe(
      [
        'text: "x: y"',
        'count: 3',
        'flag: true',
        'nested:',
        '  a: "b"',
        '  list:',
        '    - "one"',
        '    - "two"',
        'items:',
        '  - name: "first"',
        '    deep:',
        '      - k: "v"',
        '',
      ].join('\n'),
    );
  });

  it('writes a sequence of integers and rejects one that is not', () => {
    const doc: Mapping = [];
    put(doc, 'groups', [1000, 2000]);
    expect(writeDocument(doc)).toBe('groups:\n  - 1000\n  - 2000\n');
    const bad: Mapping = [];
    put(bad, 'groups', [1, 2.5]);
    expect(() => writeDocument(bad)).toThrow('yaml: sequence item: 2.5 is not an integer');
  });

  it('rejects a number that is not an integer', () => {
    const doc: Mapping = [];
    put(doc, 'count', 1.5);
    expect(() => writeDocument(doc)).toThrow('yaml: count: 1.5 is not an integer');
  });

  it('keeps hostile user keys and values inert', () => {
    const labels: Mapping = [];
    putUser(labels, 'yes', 'true');
    putUser(labels, 'a: b', 'v');
    putUser(labels, 'inject', 'x\n  evil: true');
    const doc: Mapping = [];
    put(doc, 'labels', labels);
    const text = writeDocument(doc);
    expect(text).toContain('  "yes": "true"\n');
    expect(text).toContain('  "a: b": "v"\n');
    expect(text).toContain('  "inject": "x\\n  evil: true"\n');
    expect(text.split('\n')).not.toContain('  evil: true');
  });
});
