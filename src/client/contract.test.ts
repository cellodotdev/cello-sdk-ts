// Checks the client's operations against the OpenAPI files of the pinned cello version
// (test/contract/testdata, written by scripts/pin-cello.sh). The files are read with a line
// scanner for the layout cello writes them in, because the core and the dev dependencies have no
// YAML parser.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OPERATIONS, type Operation } from './operations.js';

const operations: Record<string, Operation> = OPERATIONS;

interface Declared {
  id: string;
  method: string;
  path: string;
}

function declared(file: string): Declared[] {
  const text = readFileSync(
    new URL(`../../test/contract/testdata/${file}`, import.meta.url),
    'utf8',
  );
  const found: Declared[] = [];
  let path = '';
  let method = '';
  let inPaths = false;
  for (const line of text.split('\n')) {
    if (/^paths:/.test(line)) {
      inPaths = true;
      continue;
    }
    if (/^components:/.test(line)) break;
    if (!inPaths) continue;
    path = /^ {2}(\/\S*):\s*$/.exec(line)?.[1] ?? path;
    method = /^ {4}(get|put|post|delete|patch):\s*$/.exec(line)?.[1] ?? method;
    const id = /^ {6}operationId: (\S+)\s*$/.exec(line)?.[1];
    if (id !== undefined) found.push({ id, method: method.toUpperCase(), path });
  }
  return found;
}

describe('OpenAPI contract', () => {
  const orchestrator = declared('orchestrator-v1.openapi.yaml');
  const listWorkers = declared('worker-v1.openapi.yaml').filter((o) => o.id === 'listWorkers');

  it('reads the operations of the two files', () => {
    expect(orchestrator).toHaveLength(13);
    expect(listWorkers).toHaveLength(1);
  });

  it('has one client operation for each, with the same method and path', () => {
    for (const operation of [...orchestrator, ...listWorkers]) {
      const entry = operations[operation.id];
      expect(entry, operation.id).toBeDefined();
      expect({ id: operation.id, method: entry?.method, path: entry?.path }).toEqual(operation);
    }
  });

  it('has no operation the files do not declare', () => {
    const ids = [...orchestrator, ...listWorkers].map((o) => o.id).sort();
    expect(Object.keys(OPERATIONS).sort()).toEqual(ids);
    for (const [key, operation] of Object.entries(OPERATIONS)) expect(operation.id).toBe(key);
  });
});
