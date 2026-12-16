import type { ReadableStreamReadResult } from 'node:stream/web';
import type { CredentialSource } from './credentials.js';
import { orchestratorError } from './errors.js';

/** How much of an error response is read. */
const maxErrorBodyBytes = 64 << 10;

export interface TransportOptions {
  /** No trailing slash. */
  baseUrl: string;
  fetch: typeof fetch;
  /** Absent: no `Authorization` header. */
  credentials?: CredentialSource | undefined;
}

export interface TransportRequest {
  /** Names the call in error messages, for example `worker: register`. */
  op: string;
  method: string;
  /** Starts with `/` and may carry a query. */
  path: string;
  /** `Infinity`: no timeout. */
  timeoutMs: number;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  signal?: AbortSignal;
}

export type JsonRequest = Omit<TransportRequest, 'body' | 'contentType'> & {
  /** Sent as a JSON body when defined. */
  json?: unknown;
};

export interface TransportResponse {
  status: number;
  text: string;
}

/** Validates an orchestrator URL and trims trailing slashes. */
export function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`parse ${JSON.stringify(raw)}: ${reason}`, { cause: error });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${JSON.stringify(raw)}: scheme must be http or https`);
  }
  if (url.host === '') {
    throw new Error(`${JSON.stringify(raw)}: host is empty`);
  }
  return raw.replace(/\/+$/, '');
}

async function readCapped(response: Response, cap: number): Promise<string> {
  if (response.body === null) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value }: ReadableStreamReadResult<Uint8Array> = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // An unreadable error body only loses its text; the status still classifies the error.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, cap).toString('utf8');
}

function parseErrorBody(text: string): { code: string; message: string } {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null) {
      const { code, error } = value as { code?: unknown; error?: unknown };
      return {
        code: typeof code === 'string' ? code : '',
        message: typeof error === 'string' ? error : '',
      };
    }
  } catch {
    // Not JSON: the error has no code or text.
  }
  return { code: '', message: '' };
}

/** A `Retry-After` of whole seconds in milliseconds; an HTTP-date or anything else is `undefined`. */
function parseRetryAfter(value: string | null): number | undefined {
  const text = value?.trim();
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  return Number(text) * 1000;
}

/**
 * HTTP transport the worker and the client share. A non-2xx response is an
 * {@link OrchestratorError}; a transport failure, a timeout or an unreadable 2xx body is an
 * `UnavailableError` with status 0. When the caller's signal aborted, its reason is thrown
 * instead, so a cancelled call never looks retryable.
 */
export class Transport {
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly credentials: CredentialSource | undefined;

  constructor(options: TransportOptions) {
    this.baseUrl = options.baseUrl;
    this.fetchFn = options.fetch;
    this.credentials = options.credentials;
  }

  /**
   * The `Authorization` header value, if credentials are configured. A credential failure is not
   * an orchestrator error: it must not look retryable, and no request is sent.
   */
  private async authorization(r: TransportRequest): Promise<string | undefined> {
    if (this.credentials === undefined) return undefined;
    let token: string;
    try {
      token = await this.credentials.token(r.signal);
    } catch (error) {
      if (r.signal?.aborted) throw r.signal.reason;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`credentials for ${r.method} ${r.path}: ${reason}`, { cause: error });
    }
    // Rejected here, not by fetch: its error would count as a transport failure and be retried.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(token)) {
      throw new Error(
        `credentials for ${r.method} ${r.path}: the token contains characters that cannot be sent in a header`,
      );
    }
    return `Bearer ${token}`;
  }

  async request(r: TransportRequest): Promise<TransportResponse> {
    const { signal } = r;
    signal?.throwIfAborted();
    const authorization = await this.authorization(r);
    signal?.throwIfAborted(); // the caller can abort while the token is read
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (Number.isFinite(r.timeoutMs)) {
      timer = setTimeout(() => {
        controller.abort(new Error(`timed out after ${r.timeoutMs}ms`));
      }, r.timeoutMs);
    }
    try {
      const headers: Record<string, string> = { ...r.headers };
      if (r.contentType !== undefined) headers['content-type'] = r.contentType;
      if (authorization !== undefined) headers['authorization'] = authorization;
      let response: Response;
      try {
        response = await this.fetchFn(this.baseUrl + r.path, {
          method: r.method,
          headers,
          body: r.body,
          signal: controller.signal,
        });
      } catch (error) {
        throw this.failure(r, error);
      }
      if (response.status < 200 || response.status > 299) {
        const { code, message } = parseErrorBody(await readCapped(response, maxErrorBodyBytes));
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        throw orchestratorError(r.op, response.status, code, message, { retryAfterMs });
      }
      try {
        return { status: response.status, text: await response.text() };
      } catch (error) {
        throw this.failure(r, error, 'read response: ');
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Sends `json` (when defined) as the body and parses a JSON response; `undefined` for an empty one. */
  async json<T>(r: JsonRequest): Promise<T | undefined> {
    const { json, ...rest } = r;
    const request: TransportRequest =
      json === undefined
        ? rest
        : { ...rest, body: JSON.stringify(json), contentType: 'application/json' };
    const { text } = await this.request(request);
    if (text.trim() === '') return undefined;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw this.failure(r, error, 'read response: ');
    }
  }

  private failure(r: TransportRequest, error: unknown, prefix = ''): unknown {
    if (r.signal?.aborted) return r.signal.reason;
    const reason = error instanceof Error ? error.message : String(error);
    const text = `${r.method} ${r.path}: ${prefix}${reason}`;
    return orchestratorError(r.op, 0, '', text, { cause: new Error(text, { cause: error }) });
  }
}
