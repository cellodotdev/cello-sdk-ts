// Prints or writes the Pipeline manifests this service deploys.
//
//   pnpm build
//   node examples/pipelines/main.ts                 # print to stdout
//   node examples/pipelines/main.ts -o deploy/pipelines
import { pipelineMain } from '@cellodotdev/cello-sdk/pipeline';
import { pipelines } from './pipelines.ts';

process.exitCode = await pipelineMain(pipelines);
