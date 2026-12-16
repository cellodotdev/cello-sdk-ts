import { AsyncLocalStorage } from 'node:async_hooks';
import type { TaskContext } from './define.js';

/** Holds the context of the handler that runs in the current asynchronous call chain; the session sets it. */
export const taskStorage = new AsyncLocalStorage<TaskContext>();

/**
 * The context of the task whose handler runs in the current asynchronous call chain, for code
 * that is not passed `ctx`; `undefined` outside a handler.
 */
export function currentTask(): TaskContext | undefined {
  return taskStorage.getStore();
}
