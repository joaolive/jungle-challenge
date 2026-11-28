import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SqsWagerConsumer } from './sqs-wager-consumer';
import { StructuredLogger } from '../observability/structured-logger';

@Injectable()
export class SqsWagerPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new StructuredLogger();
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
        this.logger.errorEvent('sqs_wager_poller', 'poll_failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      })
      .finally(() => { this.active = undefined; });
  }
}
