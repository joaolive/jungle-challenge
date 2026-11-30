import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { RetryPendingReference } from '../../application/retry-pending-reference';
import { InboxMessageConflictError, ProcessWager } from '../../application/process-wager';
import { FinancialRepository } from '../../application/financial-repository';
import { WalletNotFoundError } from '../../application/get-wallet';
import { MetricsRegistry } from '../observability/metrics-registry';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_wager_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;
const playerId = randomUUID();
let admin: Client;
let app: INestApplication;
let apiUrl: string;
let walletId: string;
let firstTransactionId: string;
const previousWorkerEnabled = process.env.PENDING_WORKER_ENABLED;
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
    clientUrl: testUrl.toString(), entities: [],
    discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
  try {
    await orm.migrator.up();
  } finally {
    await orm.close(true);
  }
  process.env.DATABASE_URL = testUrl.toString();
  process.env.PENDING_WORKER_ENABLED = '0';
  process.env.OUTBOX_PUBLISHER_ENABLED = '0';
  process.env.SQS_CONSUMER_ENABLED = '0';
  process.env.LOG_ENABLED = '0';
  const { AppModule } = await import('../../app.module');
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  apiUrl = `http://127.0.0.1:${address.port}`;
  const response = await fetch(`${apiUrl}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount: '100.00', currency: 'BRL' } }),
  });
  if (response.status !== 201) throw new Error('Wallet fixture failed');
  walletId = (await response.json() as { id: string }).id;
});

afterAll(async () => {
  if (app) await app.close();
  if (previousWorkerEnabled === undefined) delete process.env.PENDING_WORKER_ENABLED;
  else process.env.PENDING_WORKER_ENABLED = previousWorkerEnabled;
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

function wager(externalTransactionId: string, amount = '80.00'): Record<string, unknown> {
  return {
    providerId: 'provider-1', externalTransactionId, playerId, walletId,
    roundId: 'round-1', gameId: 'game-1', kind: 'BET',
    money: { amount, currency: 'BRL' },
  };
}

async function submit(body: object, key: string): Promise<Response> {
  return fetch(`${apiUrl}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
}

describe('wager HTTP API', () => {
  test('rejects an explicit null reference instead of treating it as absent', async () => {
    const externalId = `null-reference-${randomUUID()}`;
    const response = await submit({
      ...wager(externalId, '1.00'), referenceExternalTransactionId: null,
    }, `key-${externalId}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PAYLOAD' });
  });

  test('rejects a zero-value bet before looking up a missing wallet', async () => {
    const response = await submit({
      ...wager(`zero-${randomUUID()}`, '0.00'), walletId: randomUUID(),
    }, `key-zero-${randomUUID()}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PAYLOAD' });
  });

  test('two BETs of 80 against 100 leave one debit and balance 20', async () => {
    const first = await submit(wager('bet-1'), 'key-1');
    const second = await submit(wager('bet-2'), 'key-2');
    const firstBody = await first.json() as {
      transactionId: string; status: string; balance: { amount: string };
    };
    const secondBody = await second.json() as { status: string; failureCode: string };

    expect(first.status).toBe(201);
    expect(firstBody.status).toBe('PROCESSED');
    expect(firstBody.balance.amount).toBe('20.00');
    firstTransactionId = firstBody.transactionId;
    expect(second.status).toBe(422);
    expect(secondBody.status).toBe('REJECTED');
    expect(secondBody.failureCode).toBe('INSUFFICIENT_FUNDS');

    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const result = await db.query<{ balance_cents: string; debits: string }>(`
        select w.balance_cents::text,
          (select count(*)::text from wallet_ledger_entries
            where wallet_id = w.id and direction = 'DEBIT') as debits
        from wallets w where w.id = $1`, [walletId]);
      expect(result.rows[0]).toEqual({ balance_cents: '2000', debits: '1' });
    } finally {
      await db.end();
    }
  });

  test('replays the original result and rejects key or external-ID conflicts', async () => {
    const replay = await submit(wager('bet-1'), 'key-1');
    const conflictingKey = await submit({
      ...wager('bet-other'), walletId: randomUUID(),
    }, 'key-1');
    const conflictingExternal = await submit(wager('bet-1'), 'another-key');
    const rejectedReplay = await submit(wager('bet-2'), 'key-2');

    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      status: 'PROCESSED', balance: { amount: '20.00' }, idempotentReplay: true,
    });
    expect(conflictingKey.status).toBe(409);
    expect((await conflictingKey.json() as { code: string }).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflictingExternal.status).toBe(409);
    expect((await conflictingExternal.json() as { code: string }).code)
      .toBe('EXTERNAL_TRANSACTION_CONFLICT');
    expect(rejectedReplay.status).toBe(422);
    expect(await rejectedReplay.json()).toMatchObject({
      failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '20.00' },
      idempotentReplay: true,
    });
  });

  test('WIN and LOSS use the same transaction path, but LOSS adds no ledger', async () => {
    const win = await submit({ ...wager('win-1', '10.00'), kind: 'WIN' }, 'win-key-1');
    const loss = await submit({ ...wager('loss-1', '0.00'), kind: 'LOSS' }, 'loss-key-1');

    expect(win.status).toBe(201);
    expect(await win.json()).toMatchObject({ status: 'PROCESSED', balance: { amount: '30.00' } });
    expect(loss.status).toBe(201);
    expect(await loss.json()).toMatchObject({ status: 'PROCESSED', balance: { amount: '30.00' } });
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const result = await db.query<{ version: number; count: string }>(`
        select w.version, (select count(*)::text from wallet_ledger_entries
          where wallet_id = w.id) as count from wallets w where w.id = $1`, [walletId]);
      expect(result.rows[0]).toEqual({ version: 3, count: '3' });
    } finally {
      await db.end();
    }
  });

  test('REFUND and ROLLBACK reverse only the referenced processed amount', async () => {
    const refund = await submit({
      ...wager('refund-1'), kind: 'REFUND', referenceExternalTransactionId: 'bet-1',
    }, 'refund-key-1');
    const rollback = await submit({
      ...wager('rollback-1'), kind: 'ROLLBACK', referenceExternalTransactionId: 'refund-1',
    }, 'rollback-key-1');

    expect(refund.status).toBe(201);
    expect(await refund.json()).toMatchObject({
      status: 'PROCESSED', balance: { amount: '110.00' },
    });
    expect(rollback.status).toBe(201);
    expect(await rollback.json()).toMatchObject({
      status: 'PROCESSED', balance: { amount: '30.00' },
    });
    const replay = await submit(wager('bet-1'), 'key-1');
    expect(await replay.json()).toMatchObject({ balance: { amount: '20.00' } });
  });

  test('persists an out-of-order REFUND as pending without changing the wallet', async () => {
    const response = await submit({
      ...wager('refund-late'), kind: 'REFUND', referenceExternalTransactionId: 'bet-late',
    }, 'refund-late-key');
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: 'PENDING_REFERENCE', idempotentReplay: false,
    });
    const wallet = await fetch(`${apiUrl}/wallets/${walletId}`);
    expect(await wallet.json()).toMatchObject({ balance: { amount: '30.00' } });
  });

  test('rejects a self-referencing refund immediately', async () => {
    const response = await submit({
      ...wager('self-refund'), kind: 'REFUND',
      referenceExternalTransactionId: 'self-refund',
    }, 'self-refund-key');
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      status: 'REJECTED', failureCode: 'REFERENCE_SELF',
    });
  });

  test('50 parallel replays create one transaction and no extra ledger', async () => {
    const payload = { ...wager('loss-parallel', '0.00'), kind: 'LOSS' };
    const responses = await Promise.all(Array.from({ length: 50 }, () =>
      submit(payload, 'parallel-key')));
    const bodies = await Promise.all(responses.map(async (response) =>
      response.json() as Promise<{ transactionId: string; idempotentReplay: boolean }>));
    expect(responses.flatMap((response, index) =>
      response.status === 200 || response.status === 201 ? []
        : [{ status: response.status, body: bodies[index] }])).toEqual([]);

    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 200)).toHaveLength(49);
    expect(new Set(bodies.map((body) => body.transactionId)).size).toBe(1);
    expect(bodies.filter((body) => body.idempotentReplay)).toHaveLength(49);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const count = await db.query<{ count: string }>(
        "select count(*) from wager_transactions where idempotency_key = 'parallel-key'",
      );
      expect(count.rows[0]?.count).toBe('1');
    } finally {
      await db.end();
    }
  });

  test('50 parallel BET requests create exactly one debit', async () => {
    const owner = randomUUID();
    const opened = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: owner, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    expect(opened.status).toBe(201);
    const replayWalletId = (await opened.json() as { id: string }).id;
    const externalId = `parallel-bet-${randomUUID()}`;
    const key = `key-${externalId}`;
    const payload = {
      ...wager(externalId, '10.00'), playerId: owner, walletId: replayWalletId,
    };
    const responses = await Promise.all(Array.from({ length: 50 }, () => submit(payload, key)));
    const bodies = await Promise.all(responses.map(async (response) => response.json() as Promise<{
      transactionId?: string; status?: string; balance?: { amount: string };
      idempotentReplay?: boolean; code?: string;
    }>));
    expect(responses.flatMap((response, index) =>
      response.status === 200 || response.status === 201 ? []
        : [{ status: response.status, body: bodies[index] }])).toEqual([]);
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 200)).toHaveLength(49);
    expect(new Set(bodies.map((body) => body.transactionId)).size).toBe(1);
    expect(bodies.every((body) => body.status === 'PROCESSED'
      && body.balance?.amount === '90.00')).toBe(true);

    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const result = await db.query<{ transactions: string; debits: string; balance: string }>(`
        select (select count(*)::text from wager_transactions where idempotency_key = $1)
          as transactions,
          (select count(*)::text from wallet_ledger_entries
            where wallet_id = $2 and direction = 'DEBIT') as debits,
          balance_cents::text as balance from wallets where id = $2`,
      [key, replayWalletId]);
      expect(result.rows[0]).toEqual({ transactions: '1', debits: '1', balance: '9000' });
    } finally {
      await db.end();
    }
    const reconciled = await fetch(`${apiUrl}/wallets/${replayWalletId}/reconciliation`, {
      method: 'POST',
    });
    expect(reconciled.status).toBe(200);
    expect(await reconciled.json()).toMatchObject({
      walletId: replayWalletId, consistent: true, checkedEntries: 2,
    });
  });

  test('replays when the external lookup sees a commit after the key lookup', async () => {
    const externalId = `replay-race-${randomUUID()}`;
    const key = `key-${externalId}`;
    const payload = { ...wager(externalId, '0.00'), kind: 'LOSS' };
    const original = await submit(payload, key);
    expect(original.status).toBe(201);
    const originalBody = await original.json() as { transactionId: string };

    const repository = app.get(FinancialRepository);
    const wagerByKey = repository.wagerByKey;
    repository.wagerByKey = async (em, idempotencyKey) => {
      if (idempotencyKey === key) return null;
      return wagerByKey.call(repository, em, idempotencyKey);
    };
    try {
      const replay = await submit(payload, key);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        transactionId: originalBody.transactionId, idempotentReplay: true,
      });
    } finally {
      repository.wagerByKey = wagerByKey;
    }
  });

  test('two app instances serialize competing BETs on one wallet', async () => {
    const secondPlayerId = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: secondPlayerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const secondWalletId = (await opening.json() as { id: string }).id;
    const { AppModule } = await import('../../app.module');
    const otherApp = await NestFactory.create(AppModule, { logger: false });
    await otherApp.listen(0, '127.0.0.1');
    try {
      const address = otherApp.getHttpServer().address() as { port: number };
      const otherUrl = `http://127.0.0.1:${address.port}`;
      const base = {
        providerId: 'provider-1', playerId: secondPlayerId,
        walletId: secondWalletId, roundId: 'round-2', gameId: 'game-1',
        kind: 'BET', money: { amount: '80.00', currency: 'BRL' },
      };
      const call = (url: string, externalTransactionId: string) =>
        fetch(`${url}/wagering/transactions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json',
            'Idempotency-Key': externalTransactionId },
          body: JSON.stringify({ ...base, externalTransactionId }),
        });
      const [first, second] = await Promise.all([
        call(apiUrl, 'competing-1'), call(otherUrl, 'competing-2'),
      ]);
      expect([first.status, second.status].sort()).toEqual([201, 422]);
      const db = new Client({ connectionString: testUrl.toString() });
      await db.connect();
      try {
        const final = await db.query<{ balance_cents: string; debits: string }>(`
          select w.balance_cents::text,
            (select count(*)::text from wallet_ledger_entries
              where wallet_id = w.id and direction = 'DEBIT') as debits
          from wallets w where w.id = $1`, [secondWalletId]);
        expect(final.rows[0]).toEqual({ balance_cents: '2000', debits: '1' });
      } finally {
        await db.end();
      }
    } finally {
      await otherApp.close();
    }
  });

  test('retries the whole transaction after a PostgreSQL deadlock error', async () => {
    const metrics = app.get(MetricsRegistry);
    const conflictCount = () => Number(metrics.lines().find((line) =>
      line.startsWith('jungle_lock_conflicts_total '))?.split(' ')[1]);
    const beforeConflicts = conflictCount();
    const player = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: player, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const targetWalletId = (await opening.json() as { id: string }).id;
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query('create sequence retry_deadlock_seq');
      await db.query(`create function raise_deadlock_once() returns trigger
        language plpgsql as $$
        begin
          if nextval('retry_deadlock_seq') = 1 then
            raise exception 'injected deadlock' using errcode = '40P01';
          end if;
          return new;
        end;
        $$`);
      await db.query(`create trigger retry_deadlock_once before update on wallets
        for each row execute function raise_deadlock_once()`);
      const response = await submit({
        providerId: 'provider-1', externalTransactionId: 'retry-deadlock',
        playerId: player, walletId: targetWalletId,
        roundId: 'round-deadlock', gameId: 'game-1', kind: 'BET',
        money: { amount: '80.00', currency: 'BRL' },
      }, 'retry-deadlock-key');
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        status: 'PROCESSED', balance: { amount: '20.00' },
      });
      expect(conflictCount()).toBe(beforeConflicts + 1);
      const count = await db.query<{ count: string }>(`
        select count(*)::text from wallet_ledger_entries where wallet_id = $1`,
      [targetWalletId]);
      expect(count.rows[0]?.count).toBe('2');
    } finally {
      await db.query('drop trigger if exists retry_deadlock_once on wallets');
      await db.query('drop function if exists raise_deadlock_once()');
      await db.query('drop sequence if exists retry_deadlock_seq');
      await db.end();
    }
  });

  test('reads a transaction by internal and provider external IDs', async () => {
    const byId = await fetch(`${apiUrl}/wagering/transactions/${firstTransactionId}`);
    const byExternal = await fetch(`${apiUrl}/providers/provider-1/wagering/transactions/bet-1`);
    const missing = await fetch(`${apiUrl}/wagering/transactions/${randomUUID()}`);

    expect(byId.status).toBe(200);
    expect(await byId.json()).toMatchObject({
      transactionId: firstTransactionId, status: 'PROCESSED', kind: 'BET',
      money: { amount: '80.00', currency: 'BRL' },
      balance: { amount: '20.00', currency: 'BRL' },
    });
    expect(byExternal.status).toBe(200);
    expect(await byExternal.json()).toMatchObject({ transactionId: firstTransactionId });
    expect(missing.status).toBe(404);
    expect((await missing.json() as { code: string }).code).toBe('TRANSACTION_NOT_FOUND');
  });

  test('retries an out-of-order REFUND after its BET commits', async () => {
    const latePlayerId = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: latePlayerId,
        initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const lateWalletId = (await opening.json() as { id: string }).id;
    const base = {
      providerId: 'provider-1', playerId: latePlayerId, walletId: lateWalletId,
      roundId: 'round-late', gameId: 'game-1',
      money: { amount: '80.00', currency: 'BRL' },
    };
    const pending = await submit({
      ...base, externalTransactionId: 'refund-before-bet', kind: 'REFUND',
      referenceExternalTransactionId: 'bet-after',
    }, 'refund-before-key');
    expect(pending.status).toBe(202);
    const bet = await submit({
      ...base, externalTransactionId: 'bet-after', kind: 'BET',
    }, 'bet-after-key');
    expect(bet.status).toBe(201);

    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1, next_attempt_at = now() - interval '1 second'
        where idempotency_key = 'refund-before-key'`);
    } finally {
      await db.end();
    }
    const processed = await app.get(RetryPendingReference).runDueOnce();
    expect(processed).toBe(1);
    const after = await fetch(`${apiUrl}/providers/provider-1/wagering/transactions/refund-before-bet`);
    expect(await after.json()).toMatchObject({
      status: 'PROCESSED', balance: { amount: '100.00' },
    });
    const wallet = await fetch(`${apiUrl}/wallets/${lateWalletId}`);
    expect(await wallet.json()).toMatchObject({ balance: { amount: '100.00' }, version: 3 });
  });

  test('rejects a pending REFUND after its reference is rejected', async () => {
    const bet = await submit(wager('bet-late'), 'bet-late-key');
    expect(bet.status).toBe(422);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1, next_attempt_at = now() - interval '1 second'
        where idempotency_key = 'refund-late-key'`);
    } finally {
      await db.end();
    }
    expect(await app.get(RetryPendingReference).runDueOnce()).toBe(1);
    const after = await fetch(`${apiUrl}/providers/provider-1/wagering/transactions/refund-late`);
    expect(await after.json()).toMatchObject({
      status: 'REJECTED', failureCode: 'REFERENCE_NOT_PROCESSED',
      balance: { amount: '30.00' },
    });
  });

  test('defers a failed pending item and continues the rest of the batch', async () => {
    const suffix = randomUUID();
    const first = await submit({
      ...wager(`pending-error-${suffix}`, '1.00'), kind: 'REFUND',
      referenceExternalTransactionId: `missing-error-${suffix}`,
    }, `pending-error-key-${suffix}`);
    const second = await submit({
      ...wager(`pending-next-${suffix}`, '1.00'), kind: 'REFUND',
      referenceExternalTransactionId: `missing-next-${suffix}`,
    }, `pending-next-key-${suffix}`);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const firstId = (await first.json() as { transactionId: string }).transactionId;
    const secondId = (await second.json() as { transactionId: string }).transactionId;
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    const repository = app.get(FinancialRepository);
    const wagerById = repository.wagerById.bind(repository);
    try {
      await db.query(`update wager_transactions
        set next_attempt_at = case when id = $1 then now() - interval '2 seconds'
          else now() - interval '1 second' end,
          retry_count = retry_count + 1
        where id in ($1, $2)`, [firstId, secondId]);
      repository.wagerById = (em, id, lock) => id === firstId
        ? Promise.reject(new Error('injected item failure')) : wagerById(em, id, lock);
      expect(await app.get(RetryPendingReference).runDueOnce()).toBeGreaterThanOrEqual(1);
      const rows = await db.query<{ id: string; status: string; retry_count: number;
        next_attempt_at: Date }>(`select id, status, retry_count, next_attempt_at
        from wager_transactions where id in ($1, $2)`, [firstId, secondId]);
      expect(rows.rows).toHaveLength(2);
      for (const row of rows.rows) {
        expect(row.status).toBe('PENDING_REFERENCE');
        expect(row.retry_count).toBe(2);
        expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
      }
      await db.query(`update wager_transactions
        set next_attempt_at = case when id = $1 then now() - interval '2 seconds'
          else now() - interval '1 second' end,
          retry_count = retry_count + 1
        where id in ($1, $2)`, [firstId, secondId]);
      const deferFailedReference = repository.deferFailedReference.bind(repository);
      repository.deferFailedReference = (em, id) => id === firstId
        ? Promise.reject(new Error('injected reschedule failure'))
        : deferFailedReference(em, id);
      try {
        expect(await app.get(RetryPendingReference).runDueOnce()).toBeGreaterThanOrEqual(1);
        const continued = await db.query<{ id: string; retry_count: number;
          next_attempt_at: Date }>(`select id, retry_count, next_attempt_at
          from wager_transactions where id in ($1, $2)`, [firstId, secondId]);
        const failed = continued.rows.find((row) => row.id === firstId);
        const successful = continued.rows.find((row) => row.id === secondId);
        expect(failed?.retry_count).toBe(3);
        expect(failed?.next_attempt_at.getTime()).toBeLessThan(Date.now());
        expect(successful?.retry_count).toBe(4);
        expect(successful?.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
      } finally {
        repository.deferFailedReference = deferFailedReference;
      }
    } finally {
      repository.wagerById = wagerById;
      await db.query(`update wager_transactions
        set next_attempt_at = now() + interval '1 day', retry_count = retry_count + 1
        where id in ($1, $2) and status = 'PENDING_REFERENCE'`, [firstId, secondId]);
      await db.end();
    }
  });

  test('expires a reference that never arrived', async () => {
    const pending = await submit({
      ...wager('refund-expired'), kind: 'REFUND',
      referenceExternalTransactionId: 'missing-forever',
    }, 'refund-expired-key');
    expect(pending.status).toBe(202);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1,
          next_attempt_at = now() - interval '1 second',
          expires_at = now() - interval '1 second'
        where idempotency_key = 'refund-expired-key'`);
    } finally {
      await db.end();
    }
    expect(await app.get(RetryPendingReference).runDueOnce()).toBe(1);
    const after = await fetch(`${apiUrl}/providers/provider-1/wagering/transactions/refund-expired`);
    expect(await after.json()).toMatchObject({
      status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND',
    });
  });

  test('does not settle a pending refund after its deadline even if the bet later processed', async () => {
    const player = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: player, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const targetWalletId = (await opening.json() as { id: string }).id;
    const base = {
      providerId: 'provider-1', playerId: player, walletId: targetWalletId,
      roundId: 'round-expired', gameId: 'game-1',
      money: { amount: '80.00', currency: 'BRL' },
    };
    const refund = await submit({
      ...base, externalTransactionId: 'expired-late-refund', kind: 'REFUND',
      referenceExternalTransactionId: 'expired-late-bet',
    }, 'expired-late-refund-key');
    expect(refund.status).toBe(202);
    const bet = await submit({
      ...base, externalTransactionId: 'expired-late-bet', kind: 'BET',
    }, 'expired-late-bet-key');
    expect(bet.status).toBe(201);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1,
          next_attempt_at = now() - interval '1 second',
          expires_at = now() - interval '1 second'
        where idempotency_key = 'expired-late-refund-key'`);
      expect(await app.get(RetryPendingReference).runDueOnce()).toBe(1);
      const row = await db.query<{ status: string; failure_code: string }>(`
        select status, failure_code from wager_transactions
        where idempotency_key = 'expired-late-refund-key'`);
      expect(row.rows[0]).toEqual({
        status: 'REJECTED', failure_code: 'REFERENCE_TIMEOUT',
      });
      const wallet = await db.query<{ balance_cents: string; ledger_count: string }>(`
        select balance_cents::text,
          (select count(*)::text from wallet_ledger_entries where wallet_id = $1) as ledger_count
        from wallets where id = $1`, [targetWalletId]);
      expect(wallet.rows[0]).toEqual({ balance_cents: '2000', ledger_count: '2' });
    } finally {
      await db.end();
    }
  });

  test('settles a refund when its reference finished before expiry but the worker ran late', async () => {
    const player = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: player, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const targetWalletId = (await opening.json() as { id: string }).id;
    const base = {
      providerId: 'provider-1', playerId: player, walletId: targetWalletId,
      roundId: 'round-worker-delay', gameId: 'game-1',
      money: { amount: '80.00', currency: 'BRL' },
    };
    expect((await submit({
      ...base, externalTransactionId: 'delayed-worker-refund', kind: 'REFUND',
      referenceExternalTransactionId: 'delayed-worker-bet',
    }, 'delayed-worker-refund-key')).status).toBe(202);
    expect((await submit({
      ...base, externalTransactionId: 'delayed-worker-bet', kind: 'BET',
    }, 'delayed-worker-bet-key')).status).toBe(201);

    await Bun.sleep(20);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1,
          next_attempt_at = now() - interval '1 second',
          expires_at = (select processed_at + interval '1 millisecond'
            from wager_transactions where idempotency_key = 'delayed-worker-bet-key')
        where idempotency_key = 'delayed-worker-refund-key'`);
      expect(await app.get(RetryPendingReference).runDueOnce()).toBe(1);
      const row = await db.query<{ status: string; failure_code: string | null }>(`
        select status, failure_code from wager_transactions
        where idempotency_key = 'delayed-worker-refund-key'`);
      expect(row.rows[0]).toEqual({ status: 'PROCESSED', failure_code: null });
      const wallet = await db.query<{ balance_cents: string }>(`
        select balance_cents::text from wallets where id = $1`, [targetWalletId]);
      expect(wallet.rows[0]?.balance_cents).toBe('10000');
    } finally {
      await db.end();
    }
  });

  test('automatic worker resumes a due reference without manual invocation', async () => {
    const player = randomUUID();
    const opening = await fetch(`${apiUrl}/wallets`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        playerId: player, initialBalance: { amount: '100.00', currency: 'BRL' },
      }),
    });
    const targetWalletId = (await opening.json() as { id: string }).id;
    const base = {
      providerId: 'provider-1', playerId: player, walletId: targetWalletId,
      roundId: 'round-auto', gameId: 'game-1',
      money: { amount: '80.00', currency: 'BRL' },
    };
    const refund = await submit({
      ...base, externalTransactionId: 'auto-refund', kind: 'REFUND',
      referenceExternalTransactionId: 'auto-bet',
    }, 'auto-refund-key');
    expect(refund.status).toBe(202);
    const bet = await submit({ ...base, externalTransactionId: 'auto-bet', kind: 'BET' },
      'auto-bet-key');
    expect(bet.status).toBe(201);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1, next_attempt_at = now() - interval '1 second'
        where idempotency_key = 'auto-refund-key'`);
    } finally {
      await db.end();
    }

    process.env.PENDING_WORKER_ENABLED = '1';
    process.env.PENDING_WORKER_POLL_MS = '50';
    const { AppModule } = await import('../../app.module');
    const workerApp = await NestFactory.create(AppModule, { logger: false });
    await workerApp.init();
    try {
      let status = '';
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const response = await fetch(`${apiUrl}/providers/provider-1/wagering/transactions/auto-refund`);
        status = (await response.json() as { status: string }).status;
        if (status === 'PROCESSED') break;
        await Bun.sleep(50);
      }
      expect(status).toBe('PROCESSED');
    } finally {
      await workerApp.close();
      process.env.PENDING_WORKER_ENABLED = '0';
      delete process.env.PENDING_WORKER_POLL_MS;
    }
  });

  test('SQS delivery commits inbox with one financial effect and detects message ID conflicts', async () => {
    const service = app.get(ProcessWager);
    const messageId = `msg-${randomUUID()}`;
    const payload = {
      providerId: 'provider-1', externalTransactionId: `inbox-${randomUUID()}`,
      playerId, walletId, roundId: 'round-inbox', gameId: 'game-1',
      kind: 'WIN' as const, money: { amount: '1.00', currency: 'BRL' },
    };
    const input = {
      payload, idempotencyKey: `key-${randomUUID()}`,
      correlationId: randomUUID(),
      delivery: { consumerName: 'wager-transactions', messageId },
    };
    const first = await service.execute(input);
    const replay = await service.execute(input);
    expect(first.status).toBe('PROCESSED');
    expect(replay).toMatchObject({
      transactionId: first.transactionId, idempotentReplay: true,
    });
    expect(service.execute({
      ...input, payload: { ...payload, money: { amount: '2.00', currency: 'BRL' } },
    })).rejects.toBeInstanceOf(InboxMessageConflictError);

    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const counts = await db.query<{
        inbox: string; ledger: string; outbox: string;
      }>(`select
        (select count(*)::text from inbox_messages where message_id = $1) as inbox,
        (select count(*)::text from wallet_ledger_entries where transaction_id = $2) as ledger,
        (select count(*)::text from outbox_messages
          where payload->'data'->>'transactionId' = $2::text) as outbox`,
      [messageId, first.transactionId]);
      expect(counts.rows[0]).toEqual({ inbox: '1', ledger: '1', outbox: '2' });
    } finally {
      await db.end();
    }
  });

  test('keeps the wallet currency in a rejected mismatch snapshot and replay', async () => {
    const service = app.get(ProcessWager);
    const payload = {
      providerId: 'provider-1', externalTransactionId: `currency-${randomUUID()}`,
      playerId, walletId, roundId: 'round-currency', gameId: 'game-1',
      kind: 'BET' as const, money: { amount: '1.00', currency: 'USD' },
    };
    const input = {
      payload, idempotencyKey: `currency-key-${randomUUID()}`,
      correlationId: randomUUID(),
    };
    const first = await service.execute(input);
    const replay = await service.execute(input);
    expect(first).toMatchObject({
      status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH',
      balance: { amount: expect.any(String), currency: 'BRL' },
    });
    expect(replay).toMatchObject({
      transactionId: first.transactionId, idempotentReplay: true,
      balance: first.balance,
    });
    const response = await fetch(`${apiUrl}/wagering/transactions/${first.transactionId}`);
    expect(await response.json()).toMatchObject({
      money: { amount: '1.00', currency: 'USD' }, balance: first.balance,
    });
  });

  test('failed SQS delivery rolls back its inbox row', async () => {
    const messageId = `msg-${randomUUID()}`;
    const input = {
      payload: {
        providerId: 'provider-1', externalTransactionId: `missing-${randomUUID()}`,
        playerId, walletId: randomUUID(), roundId: 'round-inbox', gameId: 'game-1',
        kind: 'BET' as const, money: { amount: '1.00', currency: 'BRL' },
      },
      idempotencyKey: `key-${randomUUID()}`, correlationId: randomUUID(),
      delivery: { consumerName: 'wager-transactions', messageId },
    };
    expect(app.get(ProcessWager).execute(input)).rejects.toBeInstanceOf(WalletNotFoundError);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      const result = await db.query<{ count: string }>(
        'select count(*)::text from inbox_messages where message_id = $1', [messageId]);
      expect(result.rows[0]?.count).toBe('0');
    } finally {
      await db.end();
    }
  });

  test('exposes status, duplicate, retry and outbox lag metrics without financial payloads', async () => {
    const response = await fetch(`${apiUrl}/metrics`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('jungle_wager_transactions{status="PROCESSED"}');
    expect(body).toContain('jungle_duplicate_messages_total{source="http"}');
    expect(body).toContain('jungle_outbox_lag_seconds');
    expect(body).toContain('jungle_outbox_retries');
    expect(body).not.toContain('80.00');
    expect(body).not.toContain(walletId);
  });

  test('keeps a durable historical counter when a pending reference becomes terminal', async () => {
    const read = async (): Promise<string> => (await fetch(`${apiUrl}/metrics`)).text();
    const value = (body: string, name: string, status: string): number => {
      const line = body.split('\n').find((item) => item.startsWith(`${name}{status="${status}"} `));
      if (!line) throw new Error(`Metric ${name}/${status} is missing`);
      return Number(line.split(' ')[1]);
    };
    const initial = await read();
    const referenceId = `metric-bet-${randomUUID()}`;
    const pendingId = `metric-refund-${randomUUID()}`;
    const pending = await submit({
      ...wager(pendingId, '1.00'), kind: 'REFUND',
      referenceExternalTransactionId: referenceId,
    }, `key-${pendingId}`);
    expect(pending.status).toBe(202);
    const waiting = await read();
    expect(value(waiting, 'jungle_wager_status_transitions_total', 'PENDING_REFERENCE'))
      .toBe(value(initial, 'jungle_wager_status_transitions_total', 'PENDING_REFERENCE') + 1);

    const reference = await submit(wager(referenceId, '1.00'), `key-${referenceId}`);
    expect(reference.status).toBe(201);
    const db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    try {
      await db.query(`update wager_transactions
        set retry_count = retry_count + 1, next_attempt_at = now() - interval '1 second'
        where external_transaction_id = $1`, [pendingId]);
      await app.get(RetryPendingReference).runDueOnce();
    } finally {
      await db.end();
    }
    const terminal = await read();
    expect(value(terminal, 'jungle_wager_status_transitions_total', 'PENDING_REFERENCE'))
      .toBe(value(waiting, 'jungle_wager_status_transitions_total', 'PENDING_REFERENCE'));
    expect(value(terminal, 'jungle_wager_transactions', 'PENDING_REFERENCE'))
      .toBe(value(waiting, 'jungle_wager_transactions', 'PENDING_REFERENCE') - 1);
  });
});
