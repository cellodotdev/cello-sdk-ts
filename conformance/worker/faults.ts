import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The values of CONFORMANCE_FAULT. Each breaks one rule of the worker contract.
const faultNoHeartbeat = 'no-heartbeat'; // never lets a heartbeat reach the orchestrator
const faultBadResult = 'bad-result'; // sends results whose status field is misnamed

/** What an intercepting proxy does with a request: answer it, or forward this body. */
type Intercept = (
  request: IncomingMessage,
  body: Buffer,
  response: ServerResponse,
) => 'answered' | { body: Buffer };

/**
 * Arms `fault` and returns the orchestrator URL the worker must use: `upstream` itself, or a proxy
 * on 127.0.0.1 in front of it that breaks the protocol exchange. An empty fault is a conformant
 * worker; an unknown one is an error.
 */
export async function installFault(fault: string, upstream: string): Promise<string> {
  switch (fault) {
    case '':
      return upstream;
    case faultNoHeartbeat:
      return startProxy(upstream, swallowHeartbeats);
    case faultBadResult:
      return startProxy(upstream, renameResultStatus);
    default:
      throw new Error(`unknown CONFORMANCE_FAULT ${JSON.stringify(fault)}`);
  }
}

/**
 * Answers every heartbeat itself with an empty stop list. The orchestrator never hears from the
 * worker, so it must release the worker's task as a lost delivery.
 */
const swallowHeartbeats: Intercept = (request, body, response) => {
  if (request.method !== 'POST' || !(request.url ?? '').endsWith('/heartbeat')) return { body };
  response.setHeader('content-type', 'application/json');
  response.end('{"stopTaskIds":[]}');
  return 'answered';
};

/**
 * Renames `status` to `state` in every result body. The orchestrator answers 400, so a task never
 * gets its result: the `result` scenario must fail.
 */
const renameResultStatus: Intercept = (request, body) => {
  if (request.method !== 'POST' || !(request.url ?? '').endsWith('/result')) return { body };
  const result = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  const { status, ...rest } = result;
  return { body: Buffer.from(JSON.stringify({ ...rest, state: status })) };
};

/** Headers that describe one connection, not the message, and that fetch recomputes. */
const dropped = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
]);

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Forwards a request to the upstream with fetch and relays its answer. */
async function forward(
  upstream: string,
  request: IncomingMessage,
  body: Buffer,
  response: ServerResponse,
): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (dropped.has(name) || value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const method = request.method ?? 'GET';
  const answer = await fetch(upstream.replace(/\/+$/, '') + (request.url ?? '/'), {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: new Uint8Array(body) }),
  });
  answer.headers.forEach((value, name) => {
    // fetch has already decoded the body.
    if (!dropped.has(name) && name !== 'content-encoding') response.setHeader(name, value);
  });
  response.statusCode = answer.status;
  response.end(Buffer.from(await answer.arrayBuffer()));
}

/** Serves a proxy to `upstream` on a free loopback port and returns its URL. */
async function startProxy(upstream: string, intercept: Intercept): Promise<string> {
  try {
    if (new URL(upstream).host === '') throw new Error('no host');
  } catch {
    throw new Error(`CELLO_ORCHESTRATOR_URL ${JSON.stringify(upstream)} is not a URL`);
  }
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const outcome = intercept(request, body, response);
      if (outcome !== 'answered') await forward(upstream, request, outcome.body, response);
    })().catch((error: unknown) => {
      response.statusCode = 502;
      response.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
