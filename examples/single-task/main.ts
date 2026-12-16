// The worker of the `shout` pipeline (examples/pipelines), a stage in Job mode. The orchestrator
// starts one pod per queued task with CELLO_WORKER_CAPACITY=1; the pod handles that task and
// exits, and the exit status tells the Job how it went:
//
//   0  the task succeeded
//   1  it failed or asked for a retry; the orchestrator may deliver it again
//   2  anything else: invalid options or registration, a lost session, a shutdown before the result
//   3  it failed without retry
//
//   pnpm build
//   CELLO_ORCHESTRATOR_URL=http://localhost:8080 node examples/single-task/main.ts
import { runWorker } from '@cellodotdev/cello-sdk';
import { shout } from './shout.ts';

process.exit(await runWorker({ lifecycle: 'single-task' }, (worker) => worker.register(shout)));
