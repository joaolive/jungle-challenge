import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  CreateQueueCommand, DeleteMessageCommand, DeleteQueueCommand, GetQueueAttributesCommand,
  ChangeMessageVisibilityCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { Client } from 'pg';
import { ProcessWager } from '../../application/process-wager';
import { hashLegacyInboxPayload, WagerPayload } from '../../domain/payload-hash';
import { MetricsRegistry } from '../observability/metrics-registry';
import { StructuredLogger } from '../observability/structured-logger';
import { SqsWagerConsumer } from './sqs-wager-consumer';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_sqs_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;
const suffix = randomUUID();
const inputName = `test-wagers-${suffix}.fifo`;
const dlqName = `test-wagers-dlq-${suffix}.fifo`;
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});
const previous = {
  database: process.env.DATABASE_URL,
  input: process.env.SQS_INPUT_QUEUE_NAME,
  dlq: process.env.SQS_DLQ_QUEUE_NAME,
  consumer: process.env.SQS_CONSUMER_ENABLED,
  outbox: process.env.OUTBOX_PUBLISHER_ENABLED,
  pending: process.env.PENDING_WORKER_ENABLED,
  heartbeat: process.env.SQS_VISIBILITY_HEARTBEAT_MS,
  log: process.env.LOG_ENABLED,
  retryBase: process.env.SQS_RETRY_BASE_SECONDS,
  shutdownGrace: process.env.SQS_SHUTDOWN_GRACE_MS,
};
let admin: Client;
let db: Client;
let app: INestApplication;
let consumer: SqsWagerConsumer;
let inputUrl: string;
let dlqUrl: string;
let walletId: string;
let apiUrl: string;
const playerId = randomUUID();

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(baseUrl.hostname)) {
    throw new Error('Integration tests require a local PostgreSQL instance');
  }
  admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const orm = await MikroORM.init({
    clientUrl: testUrl.toString(), entities: [],
    discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
  try { await orm.migrator.up(); } finally { await orm.close(true); }
  db = new Client({ connectionString: testUrl.toString() });
  await db.connect();
  const dlq = await sqs.send(new CreateQueueCommand({
    QueueName: dlqName, Attributes: { FifoQueue: 'true' },
  }));
  dlqUrl = dlq.QueueUrl!;
  const arn = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: dlqUrl, AttributeNames: ['QueueArn'],
  }));
  const input = await sqs.send(new CreateQueueCommand({
    QueueName: inputName,
    Attributes: {
      FifoQueue: 'true', VisibilityTimeout: '2',
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: arn.Attributes!.QueueArn, maxReceiveCount: 5,
      }),
    },
  }));
  inputUrl = input.QueueUrl!;
  process.env.DATABASE_URL = testUrl.toString();
  process.env.SQS_INPUT_QUEUE_NAME = inputName;
  process.env.SQS_DLQ_QUEUE_NAME = dlqName;
  process.env.SQS_CONSUMER_ENABLED = '0';
  process.env.OUTBOX_PUBLISHER_ENABLED = '0';
  process.env.PENDING_WORKER_ENABLED = '0';
  process.env.SQS_VISIBILITY_HEARTBEAT_MS = '200';
  process.env.LOG_ENABLED = '0';
  const { AppModule } = await import('../../app.module');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  consumer = app.get(SqsWagerConsumer);
  const address = app.getHttpServer().address() as { port: number };
  apiUrl = `http://127.0.0.1:${address.port}`;
  const response = await fetch(`${apiUrl}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount: '100.00', currency: 'BRL' } }),
  });
  walletId = (await response.json() as { id: string }).id;
});

afterAll(async () => {
  if (app) await app.close();
  if (inputUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: inputUrl }));
  if (dlqUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }));
  sqs.destroy();
  if (db) await db.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
  for (const [key, value] of Object.entries({
    DATABASE_URL: previous.database,
    SQS_INPUT_QUEUE_NAME: previous.input,
    SQS_DLQ_QUEUE_NAME: previous.dlq,
    SQS_CONSUMER_ENABLED: previous.consumer,
    OUTBOX_PUBLISHER_ENABLED: previous.outbox,
    PENDING_WORKER_ENABLED: previous.pending,
    SQS_VISIBILITY_HEARTBEAT_MS: previous.heartbeat,
    LOG_ENABLED: previous.log,
    SQS_RETRY_BASE_SECONDS: previous.retryBase,
    SQS_SHUTDOWN_GRACE_MS: previous.shutdownGrace,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function envelope(messageId: string, amount = '10.00'): object {
  return {
    messageId, type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: {
      providerId: 'provider-1', externalTransactionId: `sqs-${messageId}`,
      idempotencyKey: `key-${messageId}`,
      playerId, walletId, roundId: 'round-sqs', gameId: 'game-1',
      kind: 'BET', money: { amount, currency: 'BRL' },
    },
  };
}

async function send(body: object | string): Promise<void> {
  await sqs.send(new SendMessageCommand({
    QueueUrl: inputUrl,
    MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
    MessageGroupId: walletId, MessageDeduplicationId: randomUUID(),
  }));
}

describe('SQS wager consumer with MiniStack', () => {
  test('routes a null reference to DLQ without recording inbox', async () => {
    const messageId = randomUUID();
    const invalid = envelope(messageId, '1.00') as {
      data: Record<string, unknown>;
    };
    invalid.data.referenceExternalTransactionId = null;
    await send(invalid);
    expect(await consumer.consumeOnce(0)).toBe(1);
    const inbox = await db.query<{ count: string }>(
      'select count(*)::text from inbox_messages where message_id = $1', [messageId]);
    expect(inbox.rows[0]?.count).toBe('0');
  });

  test('acks only after inbox, transaction, ledger and outbox commit', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId));
    expect(await consumer.consumeOnce(0)).toBe(1);
    const persisted = await db.query<{ inbox: string; transactions: string; ledger: string }>(`
      select
        (select count(*)::text from inbox_messages where message_id = $1) as inbox,
        (select count(*)::text from wager_transactions
          where external_transaction_id = $2) as transactions,
        (select count(*)::text from wallet_ledger_entries l
          join wager_transactions t on t.id = l.transaction_id
          where t.external_transaction_id = $2) as ledger`,
    [messageId, `sqs-${messageId}`]);
    expect(persisted.rows[0]).toEqual({ inbox: '1', transactions: '1', ledger: '1' });
    expect(await consumer.consumeOnce(0)).toBe(0);

    await send(envelope(messageId));
    expect(await consumer.consumeOnce(0)).toBe(1);
    const count = await db.query<{ count: string }>(
      'select count(*)::text from wallet_ledger_entries where wallet_id = $1', [walletId]);
    expect(count.rows[0]?.count).toBe('2');
  });

  test('replays an inbox row written with the previous hash format', async () => {
    const messageId = randomUUID();
    const message = envelope(messageId, '1.00') as {
      data: WagerPayload & { idempotencyKey: string };
    };
    await send(message);
    expect(await consumer.consumeOnce(0)).toBe(1);
    await db.query(`update inbox_messages set payload_hash = $1 where message_id = $2`, [
      hashLegacyInboxPayload(message.data, message.data.idempotencyKey), messageId,
    ]);
    await send(message);
    expect(await consumer.consumeOnce(0)).toBe(1);
    const ledger = await db.query<{ count: string }>(`
      select count(*)::text from wallet_ledger_entries l
      join wager_transactions t on t.id = l.transaction_id
      where t.external_transaction_id = $1`, [`sqs-${messageId}`]);
    expect(ledger.rows[0]?.count).toBe('1');
  });

  test('routes malformed envelopes and reused message IDs with different payload to DLQ', async () => {
    const messageId = randomUUID();
    await send('{broken-json');
    expect(await consumer.consumeOnce(0)).toBe(1);
    await send(envelope(messageId));
    expect(await consumer.consumeOnce(0)).toBe(1);
    await send(envelope(messageId, '11.00'));
    expect(await consumer.consumeOnce(0)).toBe(1);
    const dlq = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: dlqUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0,
    }));
    expect(dlq.Messages).toHaveLength(3);
    expect((dlq.Messages ?? []).map((message) => message.Body)).toContain('{broken-json');
  });

  test('automatic poller consumes a queued wager and drains on shutdown', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    process.env.SQS_CONSUMER_ENABLED = '1';
    process.env.SQS_CONSUMER_POLL_MS = '50';
    const { AppModule } = await import('../../app.module');
    const workerApp = await NestFactory.create(AppModule, { logger: false });
    await workerApp.init();
    try {
      let count = '0';
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const result = await db.query<{ count: string }>(`
          select count(*)::text from inbox_messages where message_id = $1`, [messageId]);
        count = result.rows[0]?.count ?? '0';
        if (count === '1') break;
        await Bun.sleep(25);
      }
      expect(count).toBe('1');
    } finally {
      await workerApp.close();
      process.env.SQS_CONSUMER_ENABLED = '0';
      delete process.env.SQS_CONSUMER_POLL_MS;
    }
  });

  test('redelivery after commit but before ack has no second financial effect', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    const received = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: inputUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0,
    }));
    const message = received.Messages?.[0];
    expect(message?.Body).toBeDefined();
    const body = JSON.parse(message!.Body!) as {
      data: {
        providerId: string; externalTransactionId: string; idempotencyKey: string;
        playerId: string; walletId: string; roundId: string; gameId: string;
        kind: 'BET'; money: { amount: string; currency: string };
      };
    };
    const { idempotencyKey, ...payload } = body.data;
    const first = await app.get(ProcessWager).execute({
      payload, idempotencyKey, correlationId: randomUUID(),
      delivery: { consumerName: 'wager-transactions', messageId },
    });
    expect(first.status).toBe('PROCESSED');
    await Bun.sleep(2_100);
    expect(await consumer.consumeOnce(0)).toBe(1);
    const result = await db.query<{ count: string }>(`
      select count(*)::text from wallet_ledger_entries l
      join wager_transactions t on t.id = l.transaction_id
      where t.external_transaction_id = $1`, [`sqs-${messageId}`]);
    expect(result.rows[0]?.count).toBe('1');
  });

  test('a killed worker after commit and before ack redelivers without a second debit', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    const child = Bun.spawn(['bun', 'src/infrastructure/processes/commit-before-ack.worker.ts'], {
      env: {
        ...process.env,
        DATABASE_URL: testUrl.toString(),
        SQS_INPUT_QUEUE_NAME: inputName,
        SQS_DLQ_QUEUE_NAME: dlqName,
        SQS_CONSUMER_ENABLED: '0',
        OUTBOX_PUBLISHER_ENABLED: '0',
        PENDING_WORKER_ENABLED: '0',
        LOG_ENABLED: '0',
      },
      stdout: 'pipe', stderr: 'pipe',
    });
    try {
      const output = await Promise.race([
        child.stdout.getReader().read().then((chunk) => new TextDecoder().decode(chunk.value)),
        Bun.sleep(5_000).then(() => { throw new Error('Worker did not reach the ack boundary'); }),
      ]);
      expect(output).toContain('COMMITTED_BEFORE_ACK');
      const committed = await db.query<{ count: string }>(
        'select count(*)::text from inbox_messages where message_id = $1', [messageId]);
      expect(committed.rows[0]?.count).toBe('1');
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill('SIGKILL');
      await child.exited;
    }
    await Bun.sleep(2_100);
    expect(await consumer.consumeOnce(0)).toBe(1);
    const result = await db.query<{ count: string }>(`
      select count(*)::text from wallet_ledger_entries l
      join wager_transactions t on t.id = l.transaction_id
      where t.external_transaction_id = $1`, [`sqs-${messageId}`]);
    expect(result.rows[0]?.count).toBe('1');
  }, 10_000);

  test('extends visibility while a database lock delays settlement', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    await db.query('begin');
    await db.query('select id from wallets where id = $1 for update', [walletId]);
    let processing: Promise<number> | undefined;
    let duplicateDelivery = 0;
    try {
      processing = consumer.consumeOnce(0);
      await Bun.sleep(2_300);
      const duplicate = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: inputUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0,
      }));
      duplicateDelivery = duplicate.Messages?.length ?? 0;
    } finally {
      await db.query('rollback');
      if (processing) expect(await processing).toBe(1);
    }
    expect(duplicateDelivery).toBe(0);
  });

  test('shutdown promptly returns visibility for a wager blocked on the wallet lock', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    await db.query('begin');
    await db.query('select id from wallets where id = $1 for update', [walletId]);
    process.env.SQS_CONSUMER_ENABLED = '1';
    process.env.SQS_CONSUMER_POLL_MS = '50';
    process.env.SQS_SHUTDOWN_GRACE_MS = '100';
    const { AppModule } = await import('../../app.module');
    const workerApp = await NestFactory.create(AppModule, { logger: false });
    await workerApp.init();
    let closing: Promise<void> | undefined;
    try {
      const deadline = Date.now() + 2_000;
      let invisible = false;
      while (Date.now() < deadline) {
        const attributes = await sqs.send(new GetQueueAttributesCommand({
          QueueUrl: inputUrl,
          AttributeNames: ['ApproximateNumberOfMessagesNotVisible'],
        }));
        invisible = attributes.Attributes?.ApproximateNumberOfMessagesNotVisible === '1';
        if (invisible) break;
        await Bun.sleep(20);
      }
      expect(invisible).toBe(true);
      closing = workerApp.close();
      await Bun.sleep(300);
      const redelivered = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: inputUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0,
      }));
      expect(redelivered.Messages?.[0]?.Body ?? '').toContain(messageId);
      await sqs.send(new ChangeMessageVisibilityCommand({
        QueueUrl: inputUrl,
        ReceiptHandle: redelivered.Messages![0]!.ReceiptHandle!,
        VisibilityTimeout: 0,
      }));
    } finally {
      await db.query('rollback');
      await (closing ?? workerApp.close());
      process.env.SQS_CONSUMER_ENABLED = '0';
      delete process.env.SQS_CONSUMER_POLL_MS;
      delete process.env.SQS_SHUTDOWN_GRACE_MS;
    }
    expect(await consumer.consumeOnce(0)).toBe(1);
  }, 10_000);

  test('reports SQS duplicates and DLQ sends without message contents', async () => {
    const response = await fetch(`${apiUrl}/metrics`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toMatch(/jungle_duplicate_messages_total\{source="sqs"\} [1-9][0-9]*/);
    expect(body).toContain('jungle_dlq_manual_sends_total 3');
    expect(body).toContain('jungle_wager_processing_seconds_count');
    expect(body).not.toContain('broken-json');
    expect(body).not.toContain(walletId);
  });

  test('transient PostgreSQL failure is redelivered and reaches native DLQ after five receives', async () => {
    const messageId = randomUUID();
    const originalDatabase = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://jungle:jungle@127.0.0.1:1/jungle';
    process.env.SQS_RETRY_BASE_SECONDS = '0';
    let brokenApp: INestApplication | undefined;
    try {
      const { AppModule } = await import('../../app.module');
      brokenApp = await NestFactory.create(AppModule, { logger: false });
      await brokenApp.init();
    } finally {
      process.env.DATABASE_URL = originalDatabase;
      delete process.env.SQS_RETRY_BASE_SECONDS;
    }
    try {
      const brokenConsumer = brokenApp!.get(SqsWagerConsumer);
      await send(envelope(messageId, '1.00'));
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(await brokenConsumer.consumeOnce(0)).toBe(0);
      }
      expect(brokenApp!.get(MetricsRegistry).lines()).toContain('jungle_sqs_retries_total 5');
      let moved = false;
      for (let attempt = 0; attempt < 10 && !moved; attempt += 1) {
        await brokenConsumer.consumeOnce(0);
        const batch = await sqs.send(new ReceiveMessageCommand({
          QueueUrl: dlqUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0,
        }));
        moved = (batch.Messages ?? []).some((message) => {
          try { return JSON.parse(message.Body ?? '{}').messageId === messageId; }
          catch { return false; }
        });
        if (!moved) await Bun.sleep(50);
      }
      expect(moved).toBe(true);
      const metricsResponse = await fetch(`${apiUrl}/metrics`);
      const metricsBody = await metricsResponse.text();
      expect(metricsResponse.status).toBe(200);
      expect(Number(metricsBody.match(/^jungle_dlq_depth (\d+)$/m)?.[1])).toBeGreaterThan(0);
      const row = await db.query<{ count: string }>(
        'select count(*)::text from inbox_messages where message_id = $1', [messageId]);
      expect(row.rows[0]?.count).toBe('0');
    } finally {
      if (brokenApp) await brokenApp.close();
    }
  });

  test('releases a message received just as shutdown begins', async () => {
    const messageId = randomUUID();
    await send(envelope(messageId, '1.00'));
    const isolated = new SqsWagerConsumer(app.get(ProcessWager),
      app.get(MetricsRegistry), app.get(StructuredLogger));
    const client = (isolated as unknown as { sqs: SQSClient }).sqs;
    const originalSend = client.send.bind(client);
    let received!: () => void;
    let release!: () => void;
    const receivedSignal = new Promise<void>((resolve) => { received = resolve; });
    const releaseSignal = new Promise<void>((resolve) => { release = resolve; });
    Object.defineProperty(client, 'send', { value: async (...args: unknown[]) => {
      const response = await Reflect.apply(originalSend, client, args);
      if (args[0] instanceof ReceiveMessageCommand) {
        received();
        await releaseSignal;
      }
      return response;
    } });
    try {
      const pending = isolated.consumeOnce(0);
      await receivedSignal;
      isolated.beginShutdown();
      release();
      expect(await pending).toBe(0);
      const inbox = await db.query<{ count: string }>(
        'select count(*)::text from inbox_messages where message_id = $1', [messageId]);
      expect(inbox.rows[0]?.count).toBe('0');
      const redelivered = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: inputUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0,
      }));
      expect(redelivered.Messages?.[0]?.Body ?? '').toContain(messageId);
      await sqs.send(new DeleteMessageCommand({
        QueueUrl: inputUrl, ReceiptHandle: redelivered.Messages![0]!.ReceiptHandle!,
      }));
    } finally {
      release();
      isolated.onApplicationShutdown();
    }
  });
});
