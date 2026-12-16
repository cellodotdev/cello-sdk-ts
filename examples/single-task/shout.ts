import { defineTask } from '@cellodotdev/cello-sdk';
import { z } from 'zod';

/** The task of the `shout` pipeline's Job-mode stage (`examples/pipelines`): `{ text: "hello" }` gives `{ text: "HELLO" }`. */
export const shout = defineTask({
  name: 'shout',
  input: z.object({ text: z.string() }),
  output: z.object({ text: z.string() }),
  handler: ({ text }) => ({ text: text.toUpperCase() }),
});
