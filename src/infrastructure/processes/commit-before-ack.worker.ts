import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../app.module';
import { SqsWagerConsumer } from '../workers/sqs-wager-consumer';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const consumer = app.get(SqsWagerConsumer);
  const ackBoundary = consumer as unknown as { ack(): Promise<void> };
  ackBoundary.ack = async () => {
    process.stdout.write('COMMITTED_BEFORE_ACK\n');
    await new Promise<void>(() => undefined);
  };
  await consumer.consumeOnce(0);
  await app.close();
}

void main().catch((error: unknown) => {
  process.stderr.write(String(error) + '\n');
  process.exitCode = 1;
});
