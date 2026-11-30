import { MikroORM } from '@mikro-orm/core';
import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SqsQueueMonitor } from '../observability/sqs-queue-monitor';

@Controller('health')
export class HealthController {
  private readonly queueNames = [
    process.env.SQS_INPUT_QUEUE_NAME ?? 'wager-transactions.fifo',
    process.env.SQS_DLQ_QUEUE_NAME ?? 'wager-transactions-dlq.fifo',
    process.env.EVENTS_QUEUE_NAME ?? 'wager-events.fifo',
  ];
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    private readonly queueMonitor: SqsQueueMonitor,
  ) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<{ status: 'ready' }> {
    let databaseTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const em = this.orm.em.fork();
      const databaseCheck = Promise.race([
        em.getConnection().execute('select 1', [], 'get'),
        new Promise<never>((_, reject) => {
          databaseTimeout = setTimeout(() => reject(new Error('PostgreSQL probe timed out')), 2_000);
        }),
      ]);
      await Promise.all([
        databaseCheck,
        ...this.queueNames.map((name) => this.queueMonitor.check(name,
          AbortSignal.timeout(2_000))),
      ]);
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'PostgreSQL or SQS is unavailable',
        correlationId: randomUUID(),
      });
    } finally {
      if (databaseTimeout) clearTimeout(databaseTimeout);
    }
  }
}
