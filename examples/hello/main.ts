// A complete worker. CELLO_ORCHESTRATOR_URL names the orchestrator.
//
//   pnpm build
//   CELLO_ORCHESTRATOR_URL=http://localhost:8080 node examples/hello/main.ts
import { runWorker } from '@cellodotdev/cello-sdk';
import { greet } from './greet.ts';

process.exit(await runWorker({}, (worker) => worker.register(greet)));
