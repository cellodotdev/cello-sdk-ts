#!/usr/bin/env bash
# Packs the package and proves a clean consumer can typecheck and import every published
# entry point, and that the core loads without the optional integrations' peers.
set -euo pipefail

cd "$(dirname "$0")/.."

work=.build/pack
rm -rf "$work"
mkdir -p "$work"

pnpm build

listing=$(npm pack --dry-run --json)
unexpected=$(printf '%s' "$listing" | node -e '
  const [pack] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const bad = pack.files.map((f) => f.path).filter((p) => p !== "package.json" && p !== "README.md" && p !== "LICENSE" && !p.startsWith("dist/"));
  process.stdout.write(bad.join("\n"));
')
if [ -n "$unexpected" ]; then
  echo "pack-test: the package contains files outside package.json, README.md, LICENSE and dist/:" >&2
  echo "$unexpected" >&2
  exit 1
fi

npm pack --pack-destination "$work" >/dev/null
tarball=$(ls "$work"/*.tgz)
tarball=$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")

# Outside the repository: resolution must not find its node_modules (prom-client is a dev dependency).
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
cat > "$consumer/package.json" <<'JSON'
{"private":true,"type":"module"}
JSON
cat > "$consumer/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "target": "ES2024",
    "strict": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["index.ts"]
}
JSON
cat > "$consumer/index.ts" <<'TS'
import { PROTOCOL_VERSIONS, Worker, defineTask, type Logger } from '@cellodotdev/cello-sdk';
import { FakeOrchestrator, assertSucceeded, runTask } from '@cellodotdev/cello-sdk/testing';
import { renderPipelines, type Pipeline } from '@cellodotdev/cello-sdk/pipeline';

const greet = defineTask({ name: 'greet', handler: (input: { name: string }) => `hello ${input.name}` });
const logger: Logger | undefined = undefined;
console.log(PROTOCOL_VERSIONS, new Worker({ baseUrl: 'http://orchestrator' }).register(greet), logger);
const pipeline: Pipeline = { name: 'demo', stages: [{ name: 'fetch', image: 'example.com/fetch:1' }] };
console.log(renderPipelines([pipeline]));
console.log(new FakeOrchestrator().url, assertSucceeded(await runTask(greet, { input: { name: 'ada' } })));
TS

(
  cd "$consumer"
  npm install --no-audit --no-fund "$tarball" typescript@6.0.3 @types/node@24 >/dev/null
  npx tsc -p .
  node --input-type=module -e "await import('@cellodotdev/cello-sdk'); await import('@cellodotdev/cello-sdk/testing'); await import('@cellodotdev/cello-sdk/pipeline')"

  # The core must not load the integrations: without their peers they fail to import, and say which.
  for entry in prometheus:prom-client otel:@opentelemetry/api; do
    node --input-type=module -e "
      try {
        await import('@cellodotdev/cello-sdk/${entry%%:*}');
        console.error('${entry%%:*} imported without ${entry#*:} installed');
        process.exit(1);
      } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('${entry#*:}')) {
          console.error(error);
          process.exit(1);
        }
      }
    "
  done

  # With the peers installed they import, typecheck and run.
  npm install --no-audit --no-fund prom-client@15.1.3 @opentelemetry/api@1.10.0 >/dev/null
  cat > integrations.ts <<'TS'
import { prometheusMetrics } from '@cellodotdev/cello-sdk/prometheus';
import { otelInterceptor, type OtelInterceptorOptions } from '@cellodotdev/cello-sdk/otel';
import { Worker } from '@cellodotdev/cello-sdk';
import { Registry } from 'prom-client';

const options: OtelInterceptorOptions = {};
console.log(
  new Worker({
    baseUrl: 'http://orchestrator',
    metrics: prometheusMetrics(new Registry()),
    interceptors: [otelInterceptor(options)],
  }),
);
TS
  cat > tsconfig.integrations.json <<'JSON'
{ "extends": "./tsconfig.json", "include": ["index.ts", "integrations.ts"] }
JSON
  npx tsc -p tsconfig.integrations.json
  node --input-type=module -e "
    import { Registry } from 'prom-client';
    const { prometheusMetrics } = await import('@cellodotdev/cello-sdk/prometheus');
    const { otelInterceptor } = await import('@cellodotdev/cello-sdk/otel');
    prometheusMetrics(new Registry());
    otelInterceptor();
  "
)
echo "pack-test: ok"
