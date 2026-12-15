import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSIONS } from './index.js';

describe('PROTOCOL_VERSIONS', () => {
  it('offers protocol 1.0 and 1.1', () => {
    expect([...PROTOCOL_VERSIONS]).toEqual(['1.0', '1.1']);
  });
});
