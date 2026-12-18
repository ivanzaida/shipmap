/**
 * The interval timers of one job and the runs they start. `stop()` clears
 * the timers, refuses new runs and waits for the runs in flight. Jobs call
 * it from `beforeApplicationShutdown`: Nest calls every
 * `onApplicationShutdown` hook at once, so `WorkerRuntime` would otherwise
 * close the database pool under a run that is still querying.
 */
export class JobSchedule {
  private timers: NodeJS.Timeout[] = [];
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopped = false;

  /** Calls `task` every `ms` milliseconds; the timer never keeps the process alive. */
  every(ms: number, task: () => Promise<unknown>): void {
    if (this.stopped) {
      return;
    }
    const timer = setInterval(() => void task(), ms);
    timer.unref();
    this.timers.push(timer);
  }

  /** Starts `task` and tracks it until it settles; resolves to null once stopped. */
  run<T>(task: () => Promise<T>): Promise<T | null> {
    if (this.stopped) {
      return Promise.resolve(null);
    }
    const run = task();
    this.inFlight.add(run);
    const forget = (): void => {
      this.inFlight.delete(run);
    };
    run.then(forget, forget);
    return run;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
    await Promise.allSettled([...this.inFlight]);
  }
}
