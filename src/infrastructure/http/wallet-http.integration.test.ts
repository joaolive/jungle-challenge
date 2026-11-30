import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { NestFactory } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from 'pg';
import { configureHttp } from './configure-http';
import { WalletRecord } from '../persistence/financial-records';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_wallet_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;
const playerId = randomUUID();
let admin: Client;
let app: INestApplication;
let apiUrl: string;
let fundedWalletId: string;
let zeroWalletId: string;
const previousOutboxEnabled = process.env.OUTBOX_PUBLISHER_ENABLED;
const previousSqsConsumerEnabled = process.env.SQS_CONSUMER_ENABLED;
const previousLogEnabled = process.env.LOG_ENABLED;

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(baseUrl.hostname)) {
    throw new Error('Integration tests require a local PostgreSQL instance');
  }
  admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);

  const orm = await MikroORM.init({
    clientUrl: testUrl.toString(),
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
  try {
    await orm.migrator.up();
  } finally {
    await orm.close(true);
  }

  process.env.DATABASE_URL = testUrl.toString();
  process.env.OUTBOX_PUBLISHER_ENABLED = '0';
  process.env.SQS_CONSUMER_ENABLED = '0';
  process.env.LOG_ENABLED = '0';
  const { AppModule } = await import('../../app.module');
  app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
  configureHttp(app as NestExpressApplication);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  apiUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (app) await app.close();
  if (previousOutboxEnabled === undefined) delete process.env.OUTBOX_PUBLISHER_ENABLED;
  else process.env.OUTBOX_PUBLISHER_ENABLED = previousOutboxEnabled;
  if (previousSqsConsumerEnabled === undefined) delete process.env.SQS_CONSUMER_ENABLED;
  else process.env.SQS_CONSUMER_ENABLED = previousSqsConsumerEnabled;
  if (previousLogEnabled === undefined) delete process.env.LOG_ENABLED;
  else process.env.LOG_ENABLED = previousLogEnabled;
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});

describe('wallet HTTP API', () => {
  test('returns a generic contract error for malformed JSON', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{"playerId":invalid}',
    });
    const body = await response.json() as {
      code?: string; message?: string; correlationId?: string;
    };
    expect(response.status).toBe(400);
    expect(body.code).toBe('INVALID_PAYLOAD');
    expect(typeof body.correlationId).toBe('string');
    expect(body.message).not.toContain('invalid');
  });

  test('returns the contract error for a raw JSON body above 64 KiB', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: randomUUID(),
        initialBalance: { amount: '0.00', currency: 'BRL' },
      }) + ' '.repeat(66_000),
    });
    const body = await response.json() as { code?: string; correlationId?: string };
    expect(response.status).toBe(400);
    expect(body.code).toBe('INVALID_PAYLOAD');
    expect(typeof body.correlationId).toBe('string');
  });

  test('opens a funded wallet with atomic OPENING and one ledger entry', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const body = await response.json() as { id: string; playerId: string; balance: object; version: number };

    expect(response.status).toBe(201);
    expect(body.playerId).toBe(playerId);
    expect(body.balance).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(body.version).toBe(1);
    fundedWalletId = body.id;

    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const count = await db.query<{ count: string }>(
        'select count(*) from wallet_ledger_entries where wallet_id = $1', [body.id],
      );
      expect(count.rows[0]?.count).toBe('1');
      const outbox = await db.query<{ count: string }>(
        'select count(*) from outbox_messages where aggregate_id = $1', [body.id],
      );
      expect(outbox.rows[0]?.count).toBe('2');
    } finally {
      await db.end();
    }
  });

  test('MikroORM reads exact wallet cents above JavaScript safe integer precision', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: randomUUID(),
        initialBalance: { amount: '90071992547410.00', currency: 'BRL' },
      }),
    });
    expect(response.status).toBe(201);
    const opened = await response.json() as { id: string };
    const record = await app.get(MikroORM).em.fork().findOne(WalletRecord, opened.id);
    expect(record?.balanceCents).toBe('9007199254741000');
    expect(record?.currency).toBe('BRL');
  });

  test('returns a structured conflict for a second wallet in the same currency', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: '1.00', currency: 'BRL' },
      }),
    });
    const body = await response.json() as { code: string; correlationId: string };

    expect(response.status).toBe(409);
    expect(body.code).toBe('WALLET_ALREADY_EXISTS');
    expect(typeof body.correlationId).toBe('string');
  });

  test('rejects malformed player IDs and money with a structured error', async () => {
    const invalidPlayer = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: 'not-a-uuid',
        initialBalance: { amount: '1.00', currency: 'BRL' },
      }),
    });
    const malformedMoney = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: randomUUID(),
        initialBalance: { amount: '1.001', currency: 'BRL' },
      }),
    });

    expect(invalidPlayer.status).toBe(400);
    expect((await invalidPlayer.json() as { code: string }).code).toBe('INVALID_PAYLOAD');
    expect(malformedMoney.status).toBe(400);
    expect((await malformedMoney.json() as { code: string }).code).toBe('INVALID_PAYLOAD');
  });

  test('opens a zero-balance wallet without OPENING or ledger', async () => {
    const response = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: randomUUID(),
        initialBalance: { amount: '0.00', currency: 'BRL' },
      }),
    });
    const body = await response.json() as { id: string; version: number };
    zeroWalletId = body.id;
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const result = await db.query<{ count: string }>(
        'select count(*) from wallet_ledger_entries where wallet_id = $1', [body.id],
      );
      expect(response.status).toBe(201);
      expect(body.version).toBe(1);
      expect(result.rows[0]?.count).toBe('0');
    } finally {
      await db.end();
    }
  });

  test('reads a wallet and returns 404 for an unknown ID', async () => {
    const existing = await fetch(`${apiUrl}/wallets/${fundedWalletId}`);
    const missing = await fetch(`${apiUrl}/wallets/${randomUUID()}`);

    expect(existing.status).toBe(200);
    expect(await existing.json()).toMatchObject({
      id: fundedWalletId, playerId, balance: { amount: '100.00', currency: 'BRL' }, version: 1,
    });
    expect(missing.status).toBe(404);
    expect((await missing.json() as { code: string }).code).toBe('WALLET_NOT_FOUND');
  });

  test('reconciles wallet balance from an immutable ledger snapshot', async () => {
    const response = await fetch(`${apiUrl}/wallets/${fundedWalletId}/reconciliation`, {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      storedBalance: { amount: '100.00', currency: 'BRL' },
      calculatedBalance: { amount: '100.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      walletId: fundedWalletId, consistent: true, checkedEntries: 1,
    });
  });

  test('lists immutable ledger entries and rejects a malformed cursor', async () => {
    const response = await fetch(`${apiUrl}/wallets/${fundedWalletId}/ledger?limit=1`);
    const invalid = await fetch(`${apiUrl}/wallets/${fundedWalletId}/ledger?cursor=%%%`);
    const body = await response.json() as {
      items: Array<{ direction: string; amount: { amount: string } }>;
      nextCursor: string | null;
    };

    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.direction).toBe('CREDIT');
    expect(body.items[0]?.amount.amount).toBe('100.00');
    expect(body.nextCursor).toBeNull();
    expect(invalid.status).toBe(400);
    expect((await invalid.json() as { code: string }).code).toBe('INVALID_CURSOR');
  });

  test('rejects an oversized ledger cursor even when its JSON fields are valid', async () => {
    const cursor = Buffer.from(JSON.stringify({
      walletId: fundedWalletId, createdAt: new Date().toISOString(), id: randomUUID(),
    }) + ' '.repeat(400)).toString('base64url');
    const response = await fetch(`${apiUrl}/wallets/${fundedWalletId}/ledger?cursor=${cursor}`);
    expect(response.status).toBe(400);
    expect((await response.json() as { code: string }).code).toBe('INVALID_CURSOR');
  });

  test('pages ledger entries without duplicates and binds cursor to the wallet', async () => {
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    const transactionId = randomUUID();
    try {
      await db.query('BEGIN');
      await db.query('update wallets set balance_cents = 10100, version = 2 where id = $1',
        [fundedWalletId]);
      await db.query(`insert into wager_transactions
        (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
         player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
         status, result_balance_cents, processed_at)
        values ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
         'WIN', 100, 'BRL', 'PROCESSED', 10100, now())`,
      [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), playerId, fundedWalletId]);
      await db.query(`insert into wallet_ledger_entries
        (id, wallet_id, transaction_id, wallet_version, currency, direction,
         amount_cents, balance_before_cents, balance_after_cents)
        values ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 10000, 10100)`,
      [randomUUID(), fundedWalletId, transactionId]);
      await db.query('COMMIT');
    } finally {
      await db.end();
    }

    const first = await fetch(`${apiUrl}/wallets/${fundedWalletId}/ledger?limit=1`);
    const firstBody = await first.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(first.status).toBe(200);
    expect(firstBody.items).toHaveLength(1);
    expect(firstBody.nextCursor).not.toBeNull();
    const cursor = firstBody.nextCursor!;
    const second = await fetch(`${apiUrl}/wallets/${fundedWalletId}/ledger?limit=1&cursor=${cursor}`);
    const secondBody = await second.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.items[0]?.id).not.toBe(firstBody.items[0]?.id);
    expect(secondBody.nextCursor).toBeNull();
    const foreign = await fetch(`${apiUrl}/wallets/${zeroWalletId}/ledger?cursor=${cursor}`);
    expect(foreign.status).toBe(400);
  });

  test('pages ledger entries with distinct microseconds in the same millisecond', async () => {
    const owner = randomUUID();
    const opened = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: owner, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const wallet = await opened.json() as { id: string };
    expect(opened.status).toBe(201);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    const ledgerIds = [randomUUID(), randomUUID()];
    try {
      for (const [index, stamp] of [
        '2030-01-01T00:00:00.123456Z', '2030-01-01T00:00:00.123789Z',
      ].entries()) {
        const version = index + 2;
        const balance = 10000 + version * 100 - 100;
        const transactionId = randomUUID();
        await db.query('BEGIN');
        await db.query('UPDATE wallets SET balance_cents = $1, version = $2 WHERE id = $3',
          [balance, version, wallet.id]);
        await db.query(`INSERT INTO wager_transactions
          (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
           status, result_balance_cents, processed_at)
          VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
            'WIN', 100, 'BRL', 'PROCESSED', $7, now())`,
        [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64),
          owner, wallet.id, balance]);
        await db.query(`INSERT INTO wallet_ledger_entries
          (id, wallet_id, transaction_id, wallet_version, currency, direction,
           amount_cents, balance_before_cents, balance_after_cents, created_at)
          VALUES ($1, $2, $3, $4, 'BRL', 'CREDIT', 100, $5, $6, $7)`,
        [ledgerIds[index], wallet.id, transactionId, version,
          balance - 100, balance, stamp]);
        await db.query('COMMIT');
      }
    } finally {
      await db.end();
    }
    const first = await fetch(`${apiUrl}/wallets/${wallet.id}/ledger?limit=1`);
    const page1 = await first.json() as { items: Array<{ id: string }>; nextCursor: string };
    expect(page1.items[0]?.id).toBe(ledgerIds[1]);
    const second = await fetch(`${apiUrl}/wallets/${wallet.id}/ledger?limit=1&cursor=${page1.nextCursor}`);
    const page2 = await second.json() as { items: Array<{ id: string }>; nextCursor: string };
    expect(page2.items[0]?.id).toBe(ledgerIds[0]);
  });

  test('reports a ledger mismatch without changing data', async () => {
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query('alter table wallets disable trigger user');
      await db.query('update wallets set balance_cents = 9999 where id = $1', [fundedWalletId]);
      await db.query('alter table wallets enable trigger user');
    } finally {
      await db.end();
    }
    const response = await fetch(`${apiUrl}/wallets/${fundedWalletId}/reconciliation`, {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      storedBalance: { amount: '99.99', currency: 'BRL' },
      calculatedBalance: { amount: '101.00', currency: 'BRL' },
      difference: { amount: '-1.01', currency: 'BRL' },
      consistent: false,
      walletId: fundedWalletId, checkedEntries: 2,
    });
    const metrics = await fetch(`${apiUrl}/metrics`);
    expect(await metrics.text()).toContain('jungle_reconciliation_mismatch_total 1');
  });

  test('reports process liveness and database/SQS readiness', async () => {
    const live = await fetch(`${apiUrl}/health/live`);
    const ready = await fetch(`${apiUrl}/health/ready`);

    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ status: 'ok' });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready' });
  });

  test('readiness times out when the PostgreSQL probe hangs', async () => {
    const connection = app.get(MikroORM).em.getConnection() as unknown as {
      execute: (...args: unknown[]) => Promise<unknown>;
    };
    const originalExecute = connection.execute;
    connection.execute = (...args) => args[0] === 'select 1'
      ? new Promise<never>(() => undefined)
      : originalExecute.apply(connection, args);
    try {
      const started = performance.now();
      const response = await fetch(`${apiUrl}/health/ready`, {
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.status).toBe(503);
      expect(performance.now() - started).toBeLessThan(2_800);
    } finally {
      connection.execute = originalExecute;
    }
  });

  test('metrics returns a transient error when PostgreSQL is unavailable', async () => {
    const connection = app.get(MikroORM).em.getConnection() as unknown as {
      execute: (...args: unknown[]) => Promise<unknown>;
    };
    const originalExecute = connection.execute;
    connection.execute = (...args) => typeof args[0] === 'string'
      && args[0].includes('from wager_transactions group by status')
      ? Promise.reject(Object.assign(new Error('database unavailable'), { code: '08006' }))
      : originalExecute.apply(connection, args);
    try {
      const response = await fetch(`${apiUrl}/metrics`);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    } finally {
      connection.execute = originalExecute;
    }
  });

  test('reports not ready when SQS is unreachable while liveness remains available', async () => {
    const originalEndpoint = process.env.SQS_ENDPOINT;
    process.env.SQS_ENDPOINT = 'http://127.0.0.1:1';
    let unavailableApp: INestApplication | undefined;
    try {
      const { AppModule } = await import('../../app.module');
      unavailableApp = await NestFactory.create(AppModule, { logger: false });
      await unavailableApp.listen(0, '127.0.0.1');
      const address = unavailableApp.getHttpServer().address() as { port: number };
      const root = `http://127.0.0.1:${address.port}`;
      const live = await fetch(`${root}/health/live`);
      const ready = await fetch(`${root}/health/ready`);
      const metrics = await fetch(`${root}/metrics`, { signal: AbortSignal.timeout(3_000) });

      expect(live.status).toBe(200);
      expect(ready.status).toBe(503);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain('jungle_dlq_probe_success 0');
      expect((await ready.json() as { code: string }).code).toBe('DEPENDENCY_UNAVAILABLE');
    } finally {
      if (unavailableApp) await unavailableApp.close();
      if (originalEndpoint === undefined) delete process.env.SQS_ENDPOINT;
      else process.env.SQS_ENDPOINT = originalEndpoint;
    }
  });

  test('readiness checks configured queue names', async () => {
    const originalName = process.env.SQS_INPUT_QUEUE_NAME;
    process.env.SQS_INPUT_QUEUE_NAME = `missing-${randomUUID()}.fifo`;
    let customApp: INestApplication | undefined;
    try {
      const { AppModule } = await import('../../app.module');
      customApp = await NestFactory.create(AppModule, { logger: false });
      await customApp.listen(0, '127.0.0.1');
      const address = customApp.getHttpServer().address() as { port: number };
      const ready = await fetch(`http://127.0.0.1:${address.port}/health/ready`);
      expect(ready.status).toBe(503);
    } finally {
      if (customApp) await customApp.close();
      if (originalName === undefined) delete process.env.SQS_INPUT_QUEUE_NAME;
      else process.env.SQS_INPUT_QUEUE_NAME = originalName;
    }
  });

  test('returns 503 for a wallet read when PostgreSQL is unreachable', async () => {
    const originalDatabase = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://jungle:jungle@127.0.0.1:1/jungle';
    let unavailableApp: INestApplication | undefined;
    try {
      const { AppModule } = await import('../../app.module');
      unavailableApp = await NestFactory.create(AppModule, { logger: false });
      await unavailableApp.listen(0, '127.0.0.1');
      const address = unavailableApp.getHttpServer().address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${address.port}/wallets/${fundedWalletId}`);
      expect(response.status).toBe(503);
      expect((await response.json() as { code: string }).code).toBe('DEPENDENCY_UNAVAILABLE');
      const opening = await fetch(`http://127.0.0.1:${address.port}/wallets`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          playerId: randomUUID(), initialBalance: { amount: '1.00', currency: 'BRL' },
        }),
      });
      expect(opening.status).toBe(503);
      const wager = await fetch(`http://127.0.0.1:${address.port}/wagering/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'db-outage-key' },
        body: JSON.stringify({
          providerId: 'provider-1', externalTransactionId: 'db-outage',
          playerId, walletId: fundedWalletId, roundId: 'round-1', gameId: 'game-1',
          kind: 'BET', money: { amount: '1.00', currency: 'BRL' },
        }),
      });
      expect(wager.status).toBe(503);
    } finally {
      if (unavailableApp) await unavailableApp.close();
      if (originalDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabase;
    }
  });
});
