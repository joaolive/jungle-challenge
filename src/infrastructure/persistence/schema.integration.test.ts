import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { Client } from 'pg';

const schema = `test_finance_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle';
const table = (name: string): string => `"${schema}"."${name}"`;
const walletId = '00000000-0000-4000-8000-000000000001';
const playerId = '00000000-0000-4000-8000-000000000002';
const fundedWalletId = '00000000-0000-4000-8000-000000000003';
const fundedPlayerId = '00000000-0000-4000-8000-000000000004';
const openingId = '00000000-0000-4000-8000-000000000005';
const openingLedgerId = '00000000-0000-4000-8000-000000000006';
let orm: Awaited<ReturnType<typeof MikroORM.init>>;
let db: Client;

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(new URL(databaseUrl).hostname)) {
    throw new Error('Integration tests require a local PostgreSQL instance');
  }
  db = new Client({ connectionString: databaseUrl });
  await db.connect();
  await db.query(`CREATE SCHEMA "${schema}"`);
  orm = await MikroORM.init({
    clientUrl: databaseUrl,
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
});

afterAll(async () => {
  if (orm) await orm.close(true);
  if (db) {
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.end();
  }
});

describe('financial schema migration', () => {
  test('creates all durable financial and messaging tables', async () => {
    await orm.migrator.up({ schema });
    const result = await db.query<{ table_name: string }>(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [schema],
    );

    expect(result.rows.map((row) => row.table_name).sort()).toEqual([
      'inbox_messages', 'mikro_orm_migrations', 'outbox_messages',
      'wager_transactions', 'wallet_ledger_entries', 'wallets',
    ]);
  });

  test('rejects duplicate wallets, negative balance, and invalid currency', async () => {
    await db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 0, 1)`, [walletId, playerId]);

    await expect(db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 0, 1)`, [randomUUID(), playerId]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', -1, 1)`, [randomUUID(), randomUUID()]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'brl', 0, 1)`, [randomUUID(), randomUUID()]))
      .rejects.toMatchObject({ code: '23514' });
  });

  test('requires version one when a wallet is inserted', async () => {
    await expect(db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 0, 2)`, [randomUUID(), randomUUID()]))
      .rejects.toMatchObject({ code: '23514' });
  });

  test('keeps wallet identity immutable and increments version with balance', async () => {
    await db.query('BEGIN');
    try {
      await expect(db.query(`UPDATE ${table('wallets')} SET player_id = $1 WHERE id = $2`,
        [randomUUID(), walletId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }

    await db.query('BEGIN');
    try {
      await expect(db.query(`UPDATE ${table('wallets')}
        SET balance_cents = 1 WHERE id = $1`, [walletId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }
  });

  test('rejects a positive wallet without an atomic OPENING ledger', async () => {
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 10000, 1)`, [randomUUID(), randomUUID()]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('commits a positive wallet with OPENING and its exact ledger entry', async () => {
    await db.query('BEGIN');
    try {
      await db.query(`INSERT INTO ${table('wallets')}
        (id, player_id, currency, balance_cents, version)
        VALUES ($1, $2, 'BRL', 10000, 1)`, [fundedWalletId, fundedPlayerId]);
      await db.query(`INSERT INTO ${table('wager_transactions')}
        (id, player_id, wallet_id, kind, amount_cents, currency, status,
         result_balance_cents, processed_at)
        VALUES ($1, $2, $3, 'OPENING', 10000, 'BRL', 'PROCESSED', 10000, now())`,
      [openingId, fundedPlayerId, fundedWalletId]);
      await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
        (id, wallet_id, transaction_id, wallet_version, currency, direction,
         amount_cents, balance_before_cents, balance_after_cents)
        VALUES ($1, $2, $3, 1, 'BRL', 'CREDIT', 10000, 0, 10000)`,
      [openingLedgerId, fundedWalletId, openingId]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    const result = await db.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM ${table('wallets')} WHERE id = $1`, [fundedWalletId],
    );
    expect(result.rows[0]?.balance_cents).toBe('10000');
  });

  test('rejects a balance change without a matching ledger entry', async () => {
    await db.query('BEGIN');
    await db.query(`UPDATE ${table('wallets')}
      SET balance_cents = 10100, version = 2 WHERE id = $1`, [fundedWalletId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects an extra ledger entry without a wallet balance change', async () => {
    const transactionId = randomUUID();
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'WIN', 100, 'BRL', 'PROCESSED', 10100, now())`,
    [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), fundedPlayerId, fundedWalletId]);
    await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents)
      VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 10000, 10100)`,
    [randomUUID(), fundedWalletId, transactionId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects a debit on a zero wallet without a preceding balance edge', async () => {
    const transactionId = randomUUID();
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'BET', 100, 'BRL', 'PROCESSED', 0, now())`,
    [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), playerId, walletId]);
    await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents)
      VALUES ($1, $2, $3, 1, 'BRL', 'DEBIT', 100, 100, 0)`,
    [randomUUID(), walletId, transactionId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('accepts the first credit on a wallet opened with zero at version two', async () => {
    const transactionId = randomUUID();
    await db.query('BEGIN');
    try {
      await db.query(`UPDATE ${table('wallets')}
        SET balance_cents = 100, version = 2 WHERE id = $1`, [walletId]);
      await db.query(`INSERT INTO ${table('wager_transactions')}
        (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
         player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
         status, result_balance_cents, processed_at)
        VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
         'WIN', 100, 'BRL', 'PROCESSED', 100, now())`,
      [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), playerId, walletId]);
      await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
        (id, wallet_id, transaction_id, wallet_version, currency, direction,
         amount_cents, balance_before_cents, balance_after_cents)
        VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 0, 100)`,
      [randomUUID(), walletId, transactionId]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    const result = await db.query<{ balance_cents: string }>(`
      SELECT balance_cents FROM ${table('wallets')} WHERE id = $1`, [walletId]);
    expect(result.rows[0]?.balance_cents).toBe('100');
  });

  test('keeps ledger entries immutable after creation', async () => {
    await db.query('BEGIN');
    try {
      await expect(db.query(`UPDATE ${table('wallet_ledger_entries')}
        SET created_at = created_at + interval '1 second' WHERE id = $1`, [openingLedgerId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }

    await db.query('BEGIN');
    try {
      await expect(db.query(`DELETE FROM ${table('wallet_ledger_entries')}
        WHERE id = $1`, [openingLedgerId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }
  });

  test('prevents truncating the ledger and discarding its audit history', async () => {
    await db.query('BEGIN');
    try {
      await expect(db.query(`TRUNCATE ${table('wallet_ledger_entries')}`))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }
  });

  test('keeps terminal transaction identity and result immutable', async () => {
    await db.query('BEGIN');
    try {
      await expect(db.query(`UPDATE ${table('wager_transactions')}
        SET result_balance_cents = 9999 WHERE id = $1`, [openingId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }

    await db.query('BEGIN');
    try {
      await expect(db.query(`UPDATE ${table('wager_transactions')}
        SET amount_cents = 9999 WHERE id = $1`, [openingId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
    }
  });

  test('preserves terminal transactions without ledger against deletion', async () => {
    const lossId = randomUUID();
    const rejectedId = randomUUID();
    const lossKey = randomUUID();
    const rejectedKey = randomUUID();
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, failure_code, result_balance_cents, processed_at)
      VALUES
        ($1, 'provider-1', $2, $3, $5, $6, $7, 'round-1', 'game-1',
         'LOSS', 0, 'BRL', 'PROCESSED', null, 10000, now()),
        ($4, 'provider-1', $8, $9, $5, $6, $7, 'round-1', 'game-1',
         'BET', 20000, 'BRL', 'REJECTED', 'INSUFFICIENT_FUNDS', 10000, now())`,
    [lossId, randomUUID(), lossKey, rejectedId, 'a'.repeat(64),
      fundedPlayerId, fundedWalletId, randomUUID(), rejectedKey]);

    for (const id of [lossId, rejectedId]) {
      await expect(db.query(`DELETE FROM ${table('wager_transactions')} WHERE id = $1`, [id]))
        .rejects.toMatchObject({ code: '23514' });
    }
    const rows = await db.query<{ id: string }>(`
      SELECT id FROM ${table('wager_transactions')}
      WHERE idempotency_key IN ($1, $2)`, [lossKey, rejectedKey]);
    expect(rows.rows.map((row) => row.id).sort()).toEqual([lossId, rejectedId].sort());
  });

  test('rejects a processed WIN without its ledger entry', async () => {
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'WIN', 100, 'BRL', 'PROCESSED', 10000, now())`,
    [randomUUID(), randomUUID(), randomUUID(), 'a'.repeat(64), fundedPlayerId, fundedWalletId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects a ledger entry attached to LOSS', async () => {
    const newWalletId = randomUUID();
    const newPlayerId = randomUUID();
    const transactionId = randomUUID();
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 0, 1)`, [newWalletId, newPlayerId]);
    await db.query(`UPDATE ${table('wallets')}
      SET balance_cents = 100, version = 2 WHERE id = $1`, [newWalletId]);
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'LOSS', 0, 'BRL', 'PROCESSED', 100, now())`,
    [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), newPlayerId, newWalletId]);
    await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents)
      VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 0, 100)`,
    [randomUUID(), newWalletId, transactionId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects a ledger appended to an already committed LOSS', async () => {
    const transactionId = randomUUID();
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'LOSS', 0, 'BRL', 'PROCESSED', 10000, now())`,
    [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), fundedPlayerId, fundedWalletId]);
    await db.query('COMMIT');

    await db.query('BEGIN');
    await db.query(`UPDATE ${table('wallets')}
      SET balance_cents = 10100, version = 2 WHERE id = $1`, [fundedWalletId]);
    await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents)
      VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 10000, 10100)`,
    [randomUUID(), fundedWalletId, transactionId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects an OPENING added after a zero wallet was committed', async () => {
    const newWalletId = randomUUID();
    const newPlayerId = randomUUID();
    const openingTransactionId = randomUUID();
    await db.query(`INSERT INTO ${table('wallets')}
      (id, player_id, currency, balance_cents, version)
      VALUES ($1, $2, 'BRL', 0, 1)`, [newWalletId, newPlayerId]);

    await db.query('BEGIN');
    await db.query(`UPDATE ${table('wallets')}
      SET balance_cents = 100, version = 2 WHERE id = $1`, [newWalletId]);
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, player_id, wallet_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, $2, $3, 'OPENING', 100, 'BRL', 'PROCESSED', 100, now())`,
    [openingTransactionId, newPlayerId, newWalletId]);
    await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents)
      VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 0, 100)`,
    [randomUUID(), newWalletId, openingTransactionId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('rejects a processed transaction whose currency differs from its wallet', async () => {
    await db.query('BEGIN');
    await db.query(`INSERT INTO ${table('wager_transactions')}
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       status, result_balance_cents, processed_at)
      VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
       'LOSS', 0, 'USD', 'PROCESSED', 10000, now())`,
    [randomUUID(), randomUUID(), randomUUID(), 'a'.repeat(64), fundedPlayerId, fundedWalletId]);
    await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
  });

  test('commits a valid WIN and reconciles wallet balance with the ledger sum', async () => {
    const transactionId = randomUUID();
    await db.query('BEGIN');
    try {
      await db.query(`UPDATE ${table('wallets')}
        SET balance_cents = 10100, version = 2 WHERE id = $1`, [fundedWalletId]);
      await db.query(`INSERT INTO ${table('wager_transactions')}
        (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
         player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
         status, result_balance_cents, processed_at)
        VALUES ($1, 'provider-1', $2, $3, $4, $5, $6, 'round-1', 'game-1',
         'WIN', 100, 'BRL', 'PROCESSED', 10100, now())`,
      [transactionId, randomUUID(), randomUUID(), 'a'.repeat(64), fundedPlayerId, fundedWalletId]);
      await db.query(`INSERT INTO ${table('wallet_ledger_entries')}
        (id, wallet_id, transaction_id, wallet_version, currency, direction,
         amount_cents, balance_before_cents, balance_after_cents)
        VALUES ($1, $2, $3, 2, 'BRL', 'CREDIT', 100, 10000, 10100)`,
      [randomUUID(), fundedWalletId, transactionId]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }

    const result = await db.query<{ balance_cents: string; calculated_cents: string }>(`
      select w.balance_cents::text,
        sum(case when l.direction = 'CREDIT' then l.amount_cents::numeric
          else -l.amount_cents::numeric end)::text as calculated_cents
      from ${table('wallets')} w
      join ${table('wallet_ledger_entries')} l on l.wallet_id = w.id
      where w.id = $1 group by w.id`, [fundedWalletId]);
    expect(result.rows[0]).toEqual({ balance_cents: '10100', calculated_cents: '10100' });
  });

  test('reverses the migration', async () => {
    await orm.migrator.down({ to: 0, schema });
    const result = await db.query<{ table_name: string }>(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [schema],
    );
    expect(result.rows.map((row) => row.table_name)).toEqual(['mikro_orm_migrations']);
  });
});
