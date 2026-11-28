import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SqsWagerConsumer } from './sqs-wager-consumer';

@Injectable()
export class SqsWagerPoller implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;

  constructor(private readonly consumer: SqsWagerConsumer) {}

  onModuleInit(): void {
    if (process.env.SQS_CONSUMER_ENABLED === '0') return;
    const configured = Number(process.env.SQS_CONSUMER_POLL_MS ?? '1000');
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
    this.active = this.consumer.consumeOnce()
      .then(() => undefined)
      .catch((error: unknown) => {
        process.stderr.write(JSON.stringify({
          level: 'error', component: 'sqs_wager_poller',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }) + '\n');
      })
      .finally(() => { this.active = undefined; });
  }
}
