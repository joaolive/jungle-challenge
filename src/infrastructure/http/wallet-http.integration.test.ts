import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { NestFactory } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';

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
  const { AppModule } = await import('../../app.module');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  apiUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (app) await app.close();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});

describe('wallet HTTP API', () => {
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
});
