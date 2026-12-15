import { readFile } from 'node:fs/promises';

/**
 * Supplies the bearer token sent with every request to the orchestrator. `token` is called once
 * per request, so a source can rotate its token.
 */
export interface CredentialSource {
  /** The token to send now; `signal` aborts a slow read. Rejects when there is none. */
  token(signal?: AbortSignal): Promise<string>;
}

/** The environment variable that names a file holding the token. */
export const TOKEN_FILE_ENV = 'CELLO_TOKEN_FILE';
/** The environment variable that holds the token itself. */
export const TOKEN_ENV = 'CELLO_TOKEN';

const REDACTED = 'REDACTED';
const inspectCustom = Symbol.for('nodejs.util.inspect.custom');

/**
 * A fixed token. It never prints its value: `toString`, `toJSON` and `util.inspect` all give
 * `REDACTED`, and the token lives only in a closure, so logging it by mistake does not leak it.
 */
export function staticToken(token: string): CredentialSource {
  return Object.freeze({
    token: (): Promise<string> =>
      token === ''
        ? Promise.reject(new Error('cello: static token is empty'))
        : Promise.resolve(token),
    toString: (): string => REDACTED,
    toJSON: (): string => REDACTED,
    [inspectCustom]: (): string => REDACTED,
  });
}

/**
 * Reads the token from `path` on every call and trims surrounding white space. Kubernetes rotates
 * a projected ServiceAccount token in place, so reading per request picks up the new token without
 * a restart.
 */
export function tokenFile(path: string): CredentialSource {
  return {
    token: async (): Promise<string> => {
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`cello: read token file: ${reason}`, { cause: error });
      }
      const token = raw.trim();
      if (token === '') throw new Error(`cello: token file ${path} is empty`);
      return token;
    },
  };
}

/**
 * The source the environment configures: the file named by `CELLO_TOKEN_FILE`, else the token in
 * `CELLO_TOKEN`, else `undefined`, which sends no credentials.
 */
export function credentialsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CredentialSource | undefined {
  const path = env[TOKEN_FILE_ENV];
  if (path !== undefined && path !== '') return tokenFile(path);
  // An environment variable often carries a trailing newline from `echo` or a secret mount.
  const token = env[TOKEN_ENV]?.trim();
  if (token !== undefined && token !== '') return staticToken(token);
  return undefined;
}
