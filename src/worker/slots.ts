interface Waiter {
  resolve(acquired: boolean): void;
}

/** A FIFO counting semaphore: one slot per running task, plus one held while polling. */
export class Slots {
  private used = 0;
  private readonly waiters: Waiter[] = [];

  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get inUse(): number {
    return this.used;
  }

  tryAcquire(): boolean {
    if (this.used >= this.capacity) return false;
    this.used++;
    return true;
  }

  /** Resolves `true` once a slot is held, `false` when `signal` aborts first. */
  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.tryAcquire()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(false);
      };
      const waiter: Waiter = {
        resolve: (acquired) => {
          signal.removeEventListener('abort', onAbort);
          resolve(acquired);
        },
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next === undefined) {
      this.used--;
      return;
    }
    next.resolve(true); // the slot passes to the oldest waiter
  }
}
