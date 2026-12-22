import type { FastifyBaseLogger } from 'fastify';

/**
 * Tracks fire-and-forget work (e.g. dispatching transfers after a webhook was acknowledged)
 * so shutdown and tests can wait for it. The scheduler re-runs anything that is lost on a crash.
 */
export class BackgroundTasks {
  private readonly pending = new Set<Promise<unknown>>();
  constructor(private readonly log: FastifyBaseLogger) {}

  run(name: string, fn: () => Promise<unknown>): void {
    const p = fn()
      .catch((err) => this.log.error({ err, task: name }, 'background task failed'))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
