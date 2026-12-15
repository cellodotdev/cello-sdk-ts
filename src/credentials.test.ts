import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format, inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { credentialsFromEnv, staticToken, tokenFile } from './credentials.js';

const secret = 's3cr3t-token-value';

describe('staticToken', () => {
  it('never prints its value', async () => {
    const source = staticToken(secret);
    // What a careless caller does: print the source as if it were a string.
    const printed = source as unknown as string;
    const outputs: Record<string, string> = {
      String: String(printed),
      template: `${printed}`,
      json: JSON.stringify({ credentials: source }),
      inspect: inspect(source),
      'inspect nested': inspect({ a: { b: source } }, { depth: 5 }),
      format: format('%s %o %j', source, source, source),
      error: new Error(`auth failed for ${String(printed)}`).message,
    };
    for (const [name, output] of Object.entries(outputs)) {
      expect(output, name).not.toContain(secret);
      expect(output, name).toContain('REDACTED');
    }
    expect(await source.token()).toBe(secret);
  });

  it('is an error when empty, because it would send "Bearer "', async () => {
    await expect(staticToken('').token()).rejects.toThrow('cello: static token is empty');
  });
});

describe('tokenFile', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cello-token-'));
    path = join(dir, 'token');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the file on every call, so a rotated token is picked up', async () => {
    const source = tokenFile(path);
    await writeFile(path, 'first\n');
    expect(await source.token()).toBe('first');
    await writeFile(path, '  second \t\n');
    expect(await source.token()).toBe('second');
  });

  it('names the file when it cannot be read or is empty', async () => {
    const source = tokenFile(path);
    await expect(source.token()).rejects.toThrow(/^cello: read token file: .*ENOENT.*token/);
    await expect(source.token()).rejects.toThrow(path);
    await writeFile(path, '  \n');
    await expect(source.token()).rejects.toThrow(`cello: token file ${path} is empty`);
  });
});

describe('credentialsFromEnv', () => {
  it('prefers the file over the token and trims the token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cello-token-'));
    try {
      const path = join(dir, 'token');
      await writeFile(path, 'from-file');
      expect(
        await credentialsFromEnv({ CELLO_TOKEN_FILE: path, CELLO_TOKEN: 'from-env' })?.token(),
      ).toBe('from-file');
      expect(await credentialsFromEnv({ CELLO_TOKEN: ' from-env\n' })?.token()).toBe('from-env');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([{}, { CELLO_TOKEN: '' }, { CELLO_TOKEN: ' \n' }, { CELLO_TOKEN_FILE: '' }])(
    'sends no credentials for %j',
    (env) => {
      expect(credentialsFromEnv(env)).toBeUndefined();
    },
  );
});
