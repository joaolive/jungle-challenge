import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SqsWagerConsumer } from './sqs-wager-consumer';
import { StructuredLogger } from '../observability/structured-logger';

@Injectable()
export class SqsWagerPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new StructuredLogger();
  private readonly shutdownGraceMs = (() => {
    const configured = Number(process.env.SQS_SHUTDOWN_GRACE_MS ?? '10000');
    return Number.isSafeInteger(configured)
      ? Math.max(50, Math.min(configured, 20_000)) : 10_000;
  })();
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;
  private stopping = false;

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
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.consumer.beginShutdown();
    if (!this.active) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      this.active.then(() => true),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), this.shutdownGraceMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (!completed) await this.consumer.releaseUnconfirmed();
  }

  private poll(): void {
    if (this.stopping || this.active) return;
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
