import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/core';
import { Controller, Get, Inject, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

@Controller('health')
export class HealthController implements OnModuleDestroy {
  private readonly sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<{ status: 'ready' }> {
    try {
      const em = this.orm.em.fork();
      await Promise.all([
        em.getConnection().execute('select 1', [], 'get'),
        ...['wager-transactions.fifo', 'wager-transactions-dlq.fifo', 'wager-events.fifo']
          .map((QueueName) => this.sqs.send(new GetQueueUrlCommand({ QueueName }))),
      ]);
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'PostgreSQL or SQS is unavailable',
        correlationId: randomUUID(),
      });
    }
  }

  onModuleDestroy(): void {
    this.sqs.destroy();
  }
}
