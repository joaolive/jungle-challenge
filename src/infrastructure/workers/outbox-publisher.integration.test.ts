import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM as CoreMikroORM } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  CreateQueueCommand, DeleteMessageCommand, DeleteQueueCommand, ReceiveMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { Client } from 'pg';
import { OutboxPublisher } from './outbox-publisher';
import { OutboxPoller } from './outbox-poller';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_outbox_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;
const queueName = `test-outbox-${randomUUID()}.fifo`;
const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});
let admin: Client;
let db: Client;
let orm: Awaited<ReturnType<typeof MikroORM.init>>;
let queueUrl: string;
let first: OutboxPublisher;
let second: OutboxPublisher;
const previousQueueName = process.env.EVENTS_QUEUE_NAME;
const previousLogEnabled = process.env.LOG_ENABLED;

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(baseUrl.hostname)) {
    throw new Error('Integration tests require a local PostgreSQL instance');
  }
  admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  orm = await MikroORM.init({
    clientUrl: testUrl.toString(), entities: [],
    discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
  await orm.migrator.up();
  db = new Client({ connectionString: testUrl.toString() });
  await db.connect();
  const created = await sqs.send(new CreateQueueCommand({
    QueueName: queueName, Attributes: { FifoQueue: 'true' },
  }));
  queueUrl = created.QueueUrl!;
  process.env.EVENTS_QUEUE_NAME = queueName;
  process.env.LOG_ENABLED = '0';
  first = new OutboxPublisher(orm as unknown as CoreMikroORM);
  second = new OutboxPublisher(orm as unknown as CoreMikroORM);
});

afterAll(async () => {
  first?.onApplicationShutdown();
  second?.onApplicationShutdown();
  if (previousQueueName === undefined) delete process.env.EVENTS_QUEUE_NAME;
  else process.env.EVENTS_QUEUE_NAME = previousQueueName;
  if (previousLogEnabled === undefined) delete process.env.LOG_ENABLED;
  else process.env.LOG_ENABLED = previousLogEnabled;
  if (queueUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
  sqs.destroy();
  if (db) await db.end();
  if (orm) await orm.close(true);
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});

async function enqueue(eventId = randomUUID(), aggregateId = randomUUID()): Promise<string> {
  const payload = {
    eventId, eventType: 'WagerTransactionProcessed', version: 1,
    aggregateId, correlationId: randomUUID(),
    occurredAt: new Date().toISOString(), data: { transactionId: randomUUID() },
  };
  await db.query(`insert into outbox_messages
    (id, aggregate_id, event_type, payload, occurred_at)
    values ($1, $2, $3, $4::jsonb, $5)`,
  [eventId, payload.aggregateId, payload.eventType,
    JSON.stringify(payload), payload.occurredAt]);
  return eventId;
}

describe('outbox publisher with real SQS', () => {
  test('two publishers claim one event once and preserve its event ID', async () => {
    const id = await enqueue();
    const counts = await Promise.all([first.publishDueOnce(), second.publishDueOnce()]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);

    const row = await db.query<{ published_at: Date | null; attempts: number }>(
      'select published_at, attempts from outbox_messages where id = $1', [id]);
    expect(row.rows[0]?.published_at).not.toBeNull();
    expect(row.rows[0]?.attempts).toBe(1);
    const received = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0,
    }));
    const matches = (received.Messages ?? []).filter((message) =>
      JSON.parse(message.Body ?? '{}').eventId === id);
    expect(matches).toHaveLength(1);
  });

  test('another publisher takes over an expired claim', async () => {
    const id = await enqueue();
    await db.query(`update outbox_messages
      set claim_token = $2, claimed_until = now() - interval '1 second'
      where id = $1`, [id, randomUUID()]);
    expect(await second.publishDueOnce()).toBe(1);
    const row = await db.query<{ published_at: Date | null; claim_token: string | null }>(
      'select published_at, claim_token from outbox_messages where id = $1', [id]);
    expect(row.rows[0]?.published_at).not.toBeNull();
    expect(row.rows[0]?.claim_token).toBeNull();
  });

  test('send failure releases the claim and schedules retry', async () => {
    const id = await enqueue();
    process.env.EVENTS_QUEUE_NAME = `missing-${randomUUID()}.fifo`;
    const missing = new OutboxPublisher(orm as unknown as CoreMikroORM);
    process.env.EVENTS_QUEUE_NAME = queueName;
    try {
      expect(await missing.publishDueOnce()).toBe(0);
    } finally {
      missing.onApplicationShutdown();
    }
    const row = await db.query<{
      published_at: Date | null; claim_token: string | null;
      attempts: number; next_attempt_at: Date;
    }>('select * from outbox_messages where id = $1', [id]);
    expect(row.rows[0]?.published_at).toBeNull();
    expect(row.rows[0]?.claim_token).toBeNull();
    expect(row.rows[0]?.attempts).toBe(1);
    expect(row.rows[0]!.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    await db.query('update outbox_messages set next_attempt_at = now() where id = $1', [id]);
    expect(await first.publishDueOnce()).toBe(1);
  });

  test('a later event waits while an earlier event for the same wallet is claimed', async () => {
    const aggregateId = randomUUID();
    const firstId = await enqueue(randomUUID(), aggregateId);
    const secondId = await enqueue(randomUUID(), aggregateId);
    await db.query(`update outbox_messages
      set claim_token = $2, claimed_until = now() + interval '30 seconds'
      where id = $1`, [firstId, randomUUID()]);
    expect(await second.publishDueOnce()).toBe(0);
    await db.query(`update outbox_messages
      set claimed_until = now() - interval '1 second' where id = $1`, [firstId]);
    expect(await first.publishDueOnce()).toBe(2);
    const rows = await db.query<{ id: string; published_at: Date | null }>(`
      select id, published_at from outbox_messages where id in ($1, $2)`,
    [firstId, secondId]);
    expect(rows.rows.every((row) => row.published_at !== null)).toBe(true);
    const observed: string[] = [];
    for (let attempt = 0; attempt < 5 && observed.length < 2; attempt += 1) {
      const batch = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1,
      }));
      for (const message of batch.Messages ?? []) {
        const event = JSON.parse(message.Body ?? '{}') as {
          aggregateId?: string; eventId?: string;
        };
        if (event.aggregateId === aggregateId && event.eventId) observed.push(event.eventId);
        if (message.ReceiptHandle) {
          await sqs.send(new DeleteMessageCommand({
            QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle,
          }));
        }
      }
    }
    expect(observed).toEqual([firstId, secondId]);
  });

  test('poller publishes committed events and stops on shutdown', async () => {
    const id = await enqueue();
    const originalInterval = process.env.OUTBOX_PUBLISHER_POLL_MS;
    process.env.OUTBOX_PUBLISHER_POLL_MS = '50';
    const poller = new OutboxPoller(first);
    try {
      poller.onModuleInit();
      const deadline = Date.now() + 2_000;
      let published: Date | null = null;
      while (Date.now() < deadline) {
        const row = await db.query<{ published_at: Date | null }>(
          'select published_at from outbox_messages where id = $1', [id]);
        published = row.rows[0]?.published_at ?? null;
        if (published) break;
        await Bun.sleep(25);
      }
      expect(published).not.toBeNull();
    } finally {
      await poller.onModuleDestroy();
      if (originalInterval === undefined) delete process.env.OUTBOX_PUBLISHER_POLL_MS;
      else process.env.OUTBOX_PUBLISHER_POLL_MS = originalInterval;
    }
  });
});
