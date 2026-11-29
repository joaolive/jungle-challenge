import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { DeleteQueueCommand, GetQueueAttributesCommand, GetQueueUrlCommand,
  SQSClient } from '@aws-sdk/client-sqs';

const endpoint = process.env.SQS_ENDPOINT ?? 'http://localhost:4566';
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1', endpoint,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});

async function run(script: string, env: Record<string, string>): Promise<{
  exitCode: number; stderr: string;
}> {
  const child = Bun.spawn(['bun', script], { env, stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stderr] = await Promise.all([
    child.exited, new Response(child.stderr).text(),
  ]);
  return { exitCode, stderr };
}

test('queue setup and dependency check honor configured FIFO names', async () => {
  if (!['localhost', '127.0.0.1', 'ministack'].includes(new URL(endpoint).hostname)) {
    throw new Error('Queue integration test requires local MiniStack');
  }
  const suffix = randomUUID();
  const inputName = `test-input-${suffix}.fifo`;
  const dlqName = `test-dlq-${suffix}.fifo`;
  const eventsName = `test-events-${suffix}.fifo`;
  const env = {
    ...process.env,
    SQS_INPUT_QUEUE_NAME: inputName,
    SQS_DLQ_QUEUE_NAME: dlqName,
    EVENTS_QUEUE_NAME: eventsName,
  } as Record<string, string>;
  try {
    const created = await run('scripts/create-queues.ts', env);
    expect(created.exitCode, created.stderr).toBe(0);
    const urls = await Promise.all([inputName, dlqName, eventsName].map(async (QueueName) => {
      const response = await sqs.send(new GetQueueUrlCommand({ QueueName }));
      return response.QueueUrl!;
    }));
    const input = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: urls[0]!, AttributeNames: ['RedrivePolicy'],
    }));
    expect(JSON.parse(input.Attributes!.RedrivePolicy!) as { deadLetterTargetArn: string })
      .toMatchObject({ deadLetterTargetArn: expect.stringContaining(dlqName) });
    const checked = await run('scripts/check-dependencies.ts', env);
    expect(checked.exitCode, checked.stderr).toBe(0);
    const missing = await run('scripts/check-dependencies.ts', {
      ...env, SQS_INPUT_QUEUE_NAME: `missing-${suffix}.fifo`,
    });
    expect(missing.exitCode).not.toBe(0);
  } finally {
    for (const QueueName of [inputName, dlqName, eventsName]) {
      try {
        const queue = await sqs.send(new GetQueueUrlCommand({ QueueName }));
        if (queue.QueueUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: queue.QueueUrl }));
      } catch { /* Queue may not have been created before a failed assertion. */ }
    }
    sqs.destroy();
  }
});
