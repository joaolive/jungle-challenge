import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { CreateQueueCommand, DeleteMessageCommand, DeleteQueueCommand,
  ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Client } from 'pg';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_processes_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;
const eventQueueName = `test-process-events-${randomUUID()}.fifo`;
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
let eventQueueUrl: string;
let ports: number[];
let processes: Array<ReturnType<typeof Bun.spawn>> = [];
let walletId: string;
const playerId = randomUUID();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a TCP port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function startProcess(port: number, publishOutbox: boolean): Promise<ReturnType<typeof Bun.spawn>> {
  const child = Bun.spawn([process.execPath, 'src/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port), DATABASE_URL: testUrl.toString(),
      OUTBOX_PUBLISHER_ENABLED: publishOutbox ? '1' : '0',
      EVENTS_QUEUE_NAME: eventQueueName,
      SQS_CONSUMER_ENABLED: '0', PENDING_WORKER_ENABLED: '0',
      LOG_ENABLED: '0',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`App process exited: ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return child;
    } catch { /* The socket opens after Nest finishes booting. */ }
    await Bun.sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`App process on port ${port} did not start`);
}

async function stopProcess(child: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    child.exited.then(() => true), Bun.sleep(5_000).then(() => false),
  ]);
  if (!stopped) {
    child.kill('SIGKILL');
    await child.exited;
  }
}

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
  const queue = await sqs.send(new CreateQueueCommand({
    QueueName: eventQueueName, Attributes: { FifoQueue: 'true' },
  }));
  eventQueueUrl = queue.QueueUrl!;
  ports = [];
  while (ports.length < 3) {
    const port = await freePort();
    if (!ports.includes(port)) ports.push(port);
  }
  for (const port of ports) processes.push(await startProcess(port, false));
});

afterAll(async () => {
  await Promise.all(processes.map(stopProcess));
  if (eventQueueUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: eventQueueUrl }));
  sqs.destroy();
  if (db) await db.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});

async function submit(port: number, body: object, key: string): Promise<{
  statusCode: number; body: { status: string; balance?: { amount: string } };
}> {
  const response = await fetch(`http://127.0.0.1:${port}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
  return { statusCode: response.status, body: await response.json() as {
    status: string; balance?: { amount: string };
  } };
}

describe('three independent application processes', () => {
  test('serialize competing bets against one wallet', async () => {
    expect(new Set(processes.map((child) => child.pid)).size).toBe(3);
    const opening = await fetch(`http://127.0.0.1:${ports[0]}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    expect(opening.status).toBe(201);
    walletId = (await opening.json() as { id: string }).id;
    const body = {
      providerId: 'provider-processes', playerId, walletId,
      roundId: 'round-1', gameId: 'game-1', kind: 'BET',
      money: { amount: '80.00', currency: 'BRL' },
    };
    const results = await Promise.all(ports.map((port, index) => submit(port, {
      ...body, externalTransactionId: `bet-${index}`,
    }, `key-${index}`)));
    expect(results.filter((result) => result.body.status === 'PROCESSED')).toHaveLength(1);
    expect(results.filter((result) => result.body.status === 'REJECTED')).toHaveLength(2);
    const rows = await db.query<{ balance_cents: string; ledger_count: string }>(`
      select balance_cents::text,
        (select count(*)::text from wallet_ledger_entries where wallet_id = $1) as ledger_count
      from wallets where id = $1`, [walletId]);
    expect(rows.rows[0]).toEqual({ balance_cents: '2000', ledger_count: '2' });
  });

  test('processes different wallets independently across instances', async () => {
    const secondPlayerId = randomUUID();
    const opening = await fetch(`http://127.0.0.1:${ports[1]}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: secondPlayerId, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const secondWalletId = (await opening.json() as { id: string }).id;
    const base = {
      providerId: 'provider-processes', roundId: 'round-2',
      gameId: 'game-1', kind: 'WIN', money: { amount: '5.00', currency: 'BRL' },
    };
    const results = await Promise.all([
      submit(ports[0]!, { ...base, playerId, walletId,
        externalTransactionId: 'win-first-wallet' }, 'key-win-first'),
      submit(ports[2]!, { ...base, playerId: secondPlayerId, walletId: secondWalletId,
        externalTransactionId: 'win-second-wallet' }, 'key-win-second'),
    ]);
    expect(results.map((result) => result.body.status)).toEqual(['PROCESSED', 'PROCESSED']);
    const rows = await db.query<{ id: string; balance_cents: string }>(`
      select id::text, balance_cents::text from wallets where id in ($1, $2)`,
    [walletId, secondWalletId]);
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, row.balance_cents])))
      .toEqual({ [walletId]: '2500', [secondWalletId]: '10500' });
  });

  test('replacement process publishes the outbox after the first process exits', async () => {
    const firstEvent = await db.query<{ id: string }>(`
      select id from outbox_messages order by occurred_at, id limit 1`);
    const eventId = firstEvent.rows[0]!.id;
    const pending = await db.query<{ count: string }>(`
      select count(*)::text from outbox_messages where published_at is null`);
    expect(Number(pending.rows[0]?.count)).toBeGreaterThan(0);
    await stopProcess(processes[0]!);
    processes[0] = await startProcess(ports[0]!, true);
    const deadline = Date.now() + 5_000;
    let remaining = Number(pending.rows[0]?.count);
    while (Date.now() < deadline) {
      const rows = await db.query<{ count: string }>(`
        select count(*)::text from outbox_messages where published_at is null`);
      remaining = Number(rows.rows[0]?.count);
      if (remaining === 0) break;
      await Bun.sleep(50);
    }
    expect(remaining).toBe(0);
    let found = false;
    for (let attempt = 0; attempt < 5 && !found; attempt += 1) {
      const batch = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: eventQueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1,
      }));
      for (const message of batch.Messages ?? []) {
        if (JSON.parse(message.Body ?? '{}').eventId === eventId) found = true;
        if (message.ReceiptHandle) {
          await sqs.send(new DeleteMessageCommand({
            QueueUrl: eventQueueUrl, ReceiptHandle: message.ReceiptHandle,
          }));
        }
      }
    }
    expect(found).toBe(true);
  });
});
