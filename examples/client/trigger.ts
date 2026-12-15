import type { Client } from '@cellodotdev/cello-sdk';

/**
 * Triggers the `welcome` pipeline once per user, waits for the run and reports whether it
 * succeeded. The idempotency key makes a repeated call join the run it started instead of
 * starting another.
 */
export async function triggerWelcome(client: Client, userId: string): Promise<boolean> {
  const { run } = await client.triggerRun('default', 'welcome', {
    input: { userId },
    idempotencyKey: `welcome-${userId}`,
  });
  const finished = await client.waitRun(run.id, { timeoutMs: 10 * 60_000 });
  return finished.state === 'succeeded';
}
