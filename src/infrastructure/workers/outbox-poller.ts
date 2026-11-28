import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OutboxPublisher } from './outbox-publisher';

@Injectable()
export class OutboxPoller implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;

  constructor(private readonly publisher: OutboxPublisher) {}

  onModuleInit(): void {
    if (process.env.OUTBOX_PUBLISHER_ENABLED === '0') return;
    const configured = Number(process.env.OUTBOX_PUBLISHER_POLL_MS ?? '1000');
    const interval = Number.isSafeInteger(configured)
      ? Math.max(50, Math.min(configured, 60_000)) : 1000;
    this.timer = setInterval(() => { this.poll(); }, interval);
    this.poll();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.active) await this.active;
  }

  private poll(): void {
    if (this.active) return;
    this.active = this.publisher.publishDueOnce()
      .then(() => undefined)
      .catch((error: unknown) => {
        process.stderr.write(JSON.stringify({
          level: 'error', component: 'outbox_poller',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }) + '\n');
      })
      .finally(() => { this.active = undefined; });
  }
}
