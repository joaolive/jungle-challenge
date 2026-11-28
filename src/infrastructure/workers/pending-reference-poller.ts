import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { RetryPendingReference } from '../../application/retry-pending-reference';

@Injectable()
export class PendingReferencePoller implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;

  constructor(private readonly retry: RetryPendingReference) {}

  onModuleInit(): void {
    if (process.env.PENDING_WORKER_ENABLED === '0') return;
    const configured = Number(process.env.PENDING_WORKER_POLL_MS ?? '1000');
    const interval = Number.isSafeInteger(configured)
      ? Math.max(50, Math.min(configured, 60_000)) : 1000;
    this.timer = setInterval(() => { void this.poll(); }, interval);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.active) await this.active;
  }

  private poll(): void {
    if (this.active) return;
    this.active = this.retry.runDueOnce()
      .then(() => undefined)
      .catch((error: unknown) => {
        process.stderr.write(JSON.stringify({
          level: 'error', component: 'pending_reference_worker',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }) + '\n');
      })
      .finally(() => { this.active = undefined; });
  }
}
