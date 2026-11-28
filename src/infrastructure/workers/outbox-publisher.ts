import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/core';
import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { StructuredLogger } from '../observability/structured-logger';

interface ClaimedOutboxRow {
  id: string;
  aggregate_id: string;
  payload: object;
  attempts: number;
}

@Injectable()
export class OutboxPublisher implements OnApplicationShutdown {
  private readonly logger = new StructuredLogger();
  private readonly queueName = process.env.EVENTS_QUEUE_NAME ?? 'wager-events.fifo';
  private readonly sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
  ) {}

  async publishDueOnce(): Promise<number> {
    const em = this.orm.em.fork();
    let published = 0;
    for (let round = 0; round < 25; round += 1) {
      const token = randomUUID();
      const claimed = await em.getConnection().execute<ClaimedOutboxRow>(`
        update outbox_messages as outbox
        set claim_token = ?, claimed_until = now() + interval '60 seconds',
            attempts = outbox.attempts + 1
        from (
          select candidate.id from outbox_messages as candidate
          where candidate.published_at is null and candidate.next_attempt_at <= now()
            and (candidate.claimed_until is null or candidate.claimed_until <= now())
            and not exists (
              select 1 from outbox_messages as previous
              where previous.aggregate_id = candidate.aggregate_id
                and previous.published_at is null
                and previous.position < candidate.position
            )
          order by candidate.position
          for update of candidate skip locked limit 25
        ) as due
        where outbox.id = due.id
        returning outbox.id, outbox.aggregate_id, outbox.payload, outbox.attempts`,
      [token], 'all') as ClaimedOutboxRow[];
      if (claimed.length === 0) break;

      for (const row of claimed) {
        try {
          const queue = await this.sqs.send(new GetQueueUrlCommand({ QueueName: this.queueName }));
          if (!queue.QueueUrl) throw new Error('SQS did not return the event queue URL');
          await this.sqs.send(new SendMessageCommand({
            QueueUrl: queue.QueueUrl,
            MessageBody: JSON.stringify(row.payload),
            MessageGroupId: row.aggregate_id,
            MessageDeduplicationId: row.id,
          }));
          await em.getConnection().execute(`update outbox_messages
            set published_at = now(), claim_token = null, claimed_until = null
            where id = ? and claim_token = ?`, [row.id, token], 'run');
          published += 1;
          this.logger.info('outbox_publisher', 'published', { eventId: row.id });
        } catch (error) {
          const delaySeconds = Math.min(2 ** Math.min(row.attempts, 8), 300);
          await em.getConnection().execute(`update outbox_messages
            set next_attempt_at = now() + (?::integer * interval '1 second'),
                claim_token = null, claimed_until = null
            where id = ? and claim_token = ?`,
          [delaySeconds, row.id, token], 'run');
          this.logger.errorEvent('outbox_publisher', 'retry_scheduled', {
            eventId: row.id,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        }
      }
    }
    return published;
  }

  onApplicationShutdown(): void {
    this.sqs.destroy();
  }
}
