import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const client = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});

async function createQueue(
  QueueName: string,
  Attributes: Record<string, string>,
): Promise<string> {
  const response = await client.send(new CreateQueueCommand({ QueueName, Attributes }));
  if (!response.QueueUrl) {
    throw new Error(`SQS did not return the URL for ${QueueName}`);
  }
  return response.QueueUrl;
}

async function main(): Promise<void> {
  try {
    const dlqUrl = await createQueue('wager-transactions-dlq.fifo', {
      FifoQueue: 'true',
      MessageRetentionPeriod: '1209600',
    });
    const attributes = await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlqUrl,
        AttributeNames: ['QueueArn'],
      }),
    );
    const dlqArn = attributes.Attributes?.QueueArn;
    if (!dlqArn) {
      throw new Error('SQS did not return the dead-letter queue ARN');
    }

    await createQueue('wager-transactions.fifo', {
      FifoQueue: 'true',
      VisibilityTimeout: '60',
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: dlqArn,
        maxReceiveCount: 5,
      }),
    });
    await createQueue('wager-events.fifo', { FifoQueue: 'true' });
    process.stdout.write('SQS queues are ready\n');
  } finally {
    client.destroy();
  }
}

void main();
