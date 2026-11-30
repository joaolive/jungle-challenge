import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Injectable, OnModuleDestroy } from '@nestjs/common';

@Injectable()
export class SqsQueueMonitor implements OnModuleDestroy {
  private readonly sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  async check(name: string, abortSignal: AbortSignal): Promise<void> {
    const queueUrl = await this.url(name, abortSignal);
    const response = await this.sqs.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl, AttributeNames: ['QueueArn'],
    }), { abortSignal });
    if (!response.Attributes?.QueueArn) throw new Error('SQS queue ARN is missing');
  }

  async depth(name: string): Promise<number> {
    const abortSignal = AbortSignal.timeout(2_000);
    const queueUrl = await this.url(name, abortSignal);
    const names = ['ApproximateNumberOfMessages',
      'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed'] as const;
    const response = await this.sqs.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl, AttributeNames: [...names],
    }), { abortSignal });
    return names.reduce((total, key) => {
      const value = Number(response.Attributes?.[key]);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Invalid SQS queue attribute: ${key}`);
      }
      return total + value;
    }, 0);
  }

  onModuleDestroy(): void { this.sqs.destroy(); }

  private async url(name: string, abortSignal?: AbortSignal): Promise<string> {
    const response = await this.sqs.send(new GetQueueUrlCommand({ QueueName: name }),
      abortSignal ? { abortSignal } : undefined);
    if (!response.QueueUrl) throw new Error('SQS queue URL is missing');
    return response.QueueUrl;
  }
}
