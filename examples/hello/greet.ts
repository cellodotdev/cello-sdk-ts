import { defineTask } from '@cellodotdev/cello-sdk';
import { z } from 'zod';

/** A task with a validated input and output: the handler's types come from the schemas. */
export const greet = defineTask({
  name: 'greet',
  input: z.object({ name: z.string().min(1) }),
  output: z.object({ greeting: z.string() }),
  handler: ({ name }) => ({ greeting: `hello ${name}` }),
});
