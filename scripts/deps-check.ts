// The core has no runtime dependencies; integrations are optional peers
// (docs/adr/0001-zero-dependency-core.md, docs/adr/0003-optional-integrations.md).
import { readFileSync } from 'node:fs';

interface Manifest {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const allowedPeers = new Set(['prom-client', '@opentelemetry/api']);
const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Manifest;

const problems: string[] = [];
const dependencies = Object.keys(manifest.dependencies ?? {});
if (dependencies.length > 0) {
  problems.push(`dependencies must be empty, found: ${dependencies.join(', ')}`);
}
for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
  if (!allowedPeers.has(peer)) {
    problems.push(
      `peerDependencies may only hold ${[...allowedPeers].join(' and ')}, found: ${peer}`,
    );
  }
  if (manifest.peerDependenciesMeta?.[peer]?.optional !== true) {
    problems.push(`peer ${peer} must be optional in peerDependenciesMeta`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`deps-check: ${problem}`);
  }
  process.exit(1);
}
