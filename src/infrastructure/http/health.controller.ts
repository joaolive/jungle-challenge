import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/core';
import { Controller, Get, Inject, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

@Controller('health')
export class HealthController implements OnModuleDestroy {
  private readonly queueNames = [
    process.env.SQS_INPUT_QUEUE_NAME ?? 'wager-transactions.fifo',
    process.env.SQS_DLQ_QUEUE_NAME ?? 'wager-transactions-dlq.fifo',
    process.env.EVENTS_QUEUE_NAME ?? 'wager-events.fifo',
  ];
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
        ...this.queueNames.map(async (QueueName) => {
          const abortSignal = AbortSignal.timeout(2_000);
          const queue = await this.sqs.send(new GetQueueUrlCommand({ QueueName }), { abortSignal });
          if (!queue.QueueUrl) throw new Error('Queue URL is missing');
          await this.sqs.send(new GetQueueAttributesCommand({
            QueueUrl: queue.QueueUrl, AttributeNames: ['QueueArn'],
          }), { abortSignal });
        }),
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

  onModuleDestroy(): void {
    this.sqs.destroy();
  }
}
