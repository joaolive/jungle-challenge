import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Client } from 'pg';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const database = new Client({ connectionString: databaseUrl });
  const sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  try {
    await database.connect();
    await database.query('SELECT 1');
    for (const QueueName of [
      'wager-transactions.fifo',
      'wager-transactions-dlq.fifo',
      'wager-events.fifo',
    ]) {
      const queue = await sqs.send(new GetQueueUrlCommand({ QueueName }));
      if (!queue.QueueUrl) {
        throw new Error(`SQS did not return URL for ${QueueName}`);
      }
      const response = await sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: queue.QueueUrl,
          AttributeNames: ['FifoQueue', 'RedrivePolicy'],
        }),
      );
      if (response.Attributes?.FifoQueue !== 'true') {
        throw new Error(`${QueueName} is not FIFO`);
      }
      if (
        QueueName === 'wager-transactions.fifo' &&
        !response.Attributes.RedrivePolicy
      ) {
        throw new Error('Wager queue has no DLQ redrive policy');
      }
    }
    process.stdout.write('PostgreSQL and SQS queues are reachable\n');
  } finally {
    await database.end();
    sqs.destroy();
  }
}

void main();
