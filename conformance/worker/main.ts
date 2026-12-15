// The conformance worker: the worker-under-test contract of docs/protocol/worker-v1.md
// ("Conformance suite") on this SDK. cello's conformance runner starts it in an image and drives
// the scenarios through the orchestrator API. With CONFORMANCE_FAULT set it breaks one rule of the
// protocol on purpose; the negative runs expect the runner to notice.
import { setTimeout as delay } from 'node:timers/promises';
import {
  ExitCode,
  NonRetryableError,
  RetryError,
  defineTask,
  jsonLogger,
  runWorker,
} from '@cellodotdev/cello-sdk';
import { installFault } from './faults.ts';

const logger = jsonLogger({ write: (line) => process.stdout.write(line) });

let baseUrl: string;
try {
  baseUrl = await installFault(
    process.env['CONFORMANCE_FAULT'] ?? '',
    process.env['CELLO_ORCHESTRATOR_URL'] ?? '',
  );
} catch (error) {
  logger.error('conformance worker', { error });
  process.exit(ExitCode.ERROR);
}

const echo = defineTask({ name: 'echo', handler: (input: unknown) => input });

const fail = defineTask({
  name: 'fail',
  handler: () => {
    throw new Error('boom');
  },
});

const fatal = defineTask({
  name: 'fatal',
  handler: () => {
    throw new NonRetryableError('fatal');
  },
});

const flaky = defineTask({
  name: 'flaky',
  handler: (_input, ctx) => {
    if (ctx.task.attempt === 1) throw new RetryError('flaky', { countAttempt: true });
    return { attempt: ctx.task.attempt };
  },
});

/** The input of the sleep task; the handler ends at once when its signal aborts. */
const sleep = defineTask({
  name: 'sleep',
  input: (value: unknown) => {
    const seconds = (value as { seconds?: unknown } | null)?.seconds;
    if (typeof seconds !== 'number') throw new Error('seconds must be a number');
    return { seconds };
  },
  handler: async ({ seconds }, ctx) => {
    try {
      await delay(seconds * 1000, undefined, { signal: ctx.signal });
    } catch {
      throw ctx.signal.reason;
    }
    return { slept: seconds };
  },
});

// One registration with capacity 1: the runner expects exactly one worker, so no concurrency.
process.exit(
  await runWorker({ baseUrl, capacity: 1, logger }, (worker) => {
    worker.register(echo).register(fail).register(fatal).register(flaky).register(sleep);
  }),
);
