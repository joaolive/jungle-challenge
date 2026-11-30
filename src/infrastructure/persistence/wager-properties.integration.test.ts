import { afterAll, beforeAll, expect, test } from 'bun:test';
import { MikroORM as CoreMikroORM } from '@mikro-orm/core';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { Client } from 'pg';
import { OpenWallet } from '../../application/open-wallet';
import { IdempotencyConflictError, ProcessWager } from '../../application/process-wager';
import { RetryPendingReference } from '../../application/retry-pending-reference';
import { WagerPayload } from '../../domain/payload-hash';
import { Money } from '../../domain/money';
import { inboxRecordSchema, ledgerRecordSchema, outboxRecordSchema,
  wagerRecordSchema, walletRecordSchema } from './financial-records';
import { PostgresFinancialRepository } from './postgres-financial-repository';

const baseUrl = new URL(process.env.TEST_DATABASE_URL
  ?? 'postgresql://jungle:jungle@localhost:5432/jungle');
const databaseName = `test_properties_${randomUUID().replaceAll('-', '')}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${databaseName}`;

const baseOperation = fc.record({
  wallet: fc.integer({ min: 0, max: 1 }),
  kind: fc.constantFrom('BET' as const, 'WIN' as const, 'LOSS' as const),
  amount: fc.constantFrom('1.00', '2.50', '5.00', '15.00', '40.00'),
});
const scenario = fc.record({
  bases: fc.array(baseOperation, { minLength: 3, maxLength: 8 }),
  reversals: fc.array(fc.record({
    target: fc.nat(),
    kind: fc.constantFrom('REFUND' as const, 'ROLLBACK' as const),
    wrongAmount: fc.boolean(),
  }), { maxLength: 4 }),
  duplicates: fc.array(fc.nat(), { maxLength: 4 }),
  order: fc.array(fc.nat(), { minLength: 1, maxLength: 17 }),
});

interface Command {
  payload: WagerPayload;
  idempotencyKey: string;
}

let admin: Client;
let db: Client;
let orm: Awaited<ReturnType<typeof MikroORM.init>>;
let openWallet: OpenWallet;
let processWager: ProcessWager;
let retryPending: RetryPendingReference;

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(baseUrl.hostname)) {
    throw new Error('Property tests require a local PostgreSQL instance');
  }
  admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  orm = await MikroORM.init({
    clientUrl: testUrl.toString(),
    entities: [walletRecordSchema, wagerRecordSchema, ledgerRecordSchema,
      inboxRecordSchema, outboxRecordSchema],
    extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
  });
  await orm.migrator.up();
  db = new Client({ connectionString: testUrl.toString() });
  await db.connect();
  const repository = new PostgresFinancialRepository();
  const serviceOrm = orm as unknown as CoreMikroORM;
  openWallet = new OpenWallet(serviceOrm, repository);
  processWager = new ProcessWager(serviceOrm, repository);
  retryPending = new RetryPendingReference(serviceOrm, repository);
});

afterAll(async () => {
  if (db) await db.end();
  if (orm) await orm.close(true);
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});

const submit = (command: Command) => processWager.execute({
  ...command, correlationId: 'property-test',
});

test('generated races preserve balances, ledger, reversals and idempotency', async () => {
  await fc.assert(fc.asyncProperty(scenario, async (sample) => {
    const caseId = randomUUID();
    const wallets = await Promise.all(Array.from({ length: 3 }, (_, index) =>
      openWallet.execute({
        playerId: randomUUID(),
        initialBalance: Money.from({ amount: index === 2 ? '100.00' : '50.00', currency: 'BRL' }),
        correlationId: caseId,
      })));
    const roundId = `round-${caseId}`;
    const makeCommand = (
      wallet: (typeof wallets)[number], kind: WagerPayload['kind'], amount: string,
      referenceExternalTransactionId?: string,
    ): Command => {
      const externalTransactionId = randomUUID();
      return {
        idempotencyKey: `property:${externalTransactionId}`,
        payload: {
          providerId: 'property-provider', externalTransactionId,
          playerId: wallet.playerId, walletId: wallet.id,
          roundId, gameId: 'property-game', kind,
          money: { amount, currency: 'BRL' },
          ...(referenceExternalTransactionId === undefined
            ? {} : { referenceExternalTransactionId }),
        },
      };
    };

    // Esta referência chega antes da BET em todas as execuções, independentemente do sorteio.
    const anchorBet = makeCommand(wallets[2]!, 'BET', '5.00');
    const anchorRefund = makeCommand(wallets[2]!, 'REFUND', '5.00',
      anchorBet.payload.externalTransactionId);
    expect((await submit(anchorRefund)).status).toBe('PENDING_REFERENCE');

    const bases = sample.bases.map((op) => makeCommand(
      wallets[op.wallet]!, op.kind, op.kind === 'LOSS' ? '0.00' : op.amount,
    ));
    const referenceTargets = bases.filter((command) => command.payload.kind !== 'LOSS');
    const reversals = referenceTargets.length === 0 ? [] : sample.reversals.map((op) => {
      const target = referenceTargets[op.target % referenceTargets.length]!;
      const wallet = wallets.find((candidate) => candidate.id === target.payload.walletId)!;
      return makeCommand(wallet, op.kind,
        op.wrongAmount ? '0.01' : target.payload.money.amount,
        target.payload.externalTransactionId);
    });
    const unique = [anchorBet, ...bases, ...reversals];
    const commands = [
      ...unique,
      ...sample.duplicates.map((index) => unique[index % unique.length]!),
    ];
    const ordered = commands.map((command, index) => ({
      command, priority: sample.order[index % sample.order.length]!, index,
    })).sort((left, right) => left.priority - right.priority || left.index - right.index);
    const results = await Promise.all(ordered.map(({ command }) => submit(command)));

    const byKey = new Map<string, typeof results>();
    ordered.forEach(({ command }, index) => {
      const group = byKey.get(command.idempotencyKey) ?? [];
      group.push(results[index]!);
      byKey.set(command.idempotencyKey, group);
    });
    for (const group of byKey.values()) {
      expect(new Set(group.map((result) => result.transactionId)).size).toBe(1);
      expect(group.filter((result) => !result.idempotentReplay)).toHaveLength(1);
    }

    // Antecipar o agendamento testa o worker sem esperar cinco segundos por execução.
    await db.query(`UPDATE wager_transactions
      SET next_attempt_at = now() - interval '1 second', retry_count = retry_count + 1
      WHERE status = 'PENDING_REFERENCE' AND round_id = $1`, [roundId]);
    await retryPending.runDueOnce();
    const anchorRollback = makeCommand(wallets[2]!, 'ROLLBACK', '5.00',
      anchorRefund.payload.externalTransactionId);
    expect((await submit(anchorRollback)).status).toBe('PROCESSED');

    const walletIds = wallets.map((wallet) => wallet.id);
    const states = await db.query<{ external_transaction_id: string; status: string }>(`
      SELECT external_transaction_id, status FROM wager_transactions
      WHERE wallet_id = ANY($1::uuid[]) AND kind <> 'OPENING'`, [walletIds]);
    expect(states.rows).toHaveLength(unique.length + 2);
    expect(states.rows.every((row) => row.status === 'PROCESSED' || row.status === 'REJECTED'))
      .toBe(true);
    expect(new Set(states.rows.map((row) => row.external_transaction_id)).size)
      .toBe(states.rows.length);
    const stateByExternal = new Map(states.rows.map((row) =>
      [row.external_transaction_id, row.status]));
    expect(stateByExternal.get(anchorBet.payload.externalTransactionId)).toBe('PROCESSED');
    expect(stateByExternal.get(anchorRefund.payload.externalTransactionId)).toBe('PROCESSED');
    expect(stateByExternal.get(anchorRollback.payload.externalTransactionId)).toBe('PROCESSED');
    for (const base of bases) {
      if (base.payload.kind === 'WIN' || base.payload.kind === 'LOSS') {
        expect(stateByExternal.get(base.payload.externalTransactionId)).toBe('PROCESSED');
      }
    }
    reversals.forEach((reversal, index) => {
      if (sample.reversals[index]!.wrongAmount) {
        expect(stateByExternal.get(reversal.payload.externalTransactionId)).toBe('REJECTED');
      }
    });

    const balances = await db.query<{
      id: string; balance: string; version: number; ledger_balance: string; entries: number;
    }>(`SELECT w.id::text, w.balance_cents::text AS balance, w.version,
        coalesce(sum(CASE l.direction WHEN 'CREDIT' THEN l.amount_cents::numeric
          ELSE -l.amount_cents::numeric END), 0)::text AS ledger_balance,
        count(l.id)::integer AS entries
      FROM wallets w LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
      WHERE w.id = ANY($1::uuid[]) GROUP BY w.id`, [walletIds]);
    expect(balances.rows).toHaveLength(wallets.length);
    for (const row of balances.rows) {
      expect(row.balance).toBe(row.ledger_balance);
      expect(BigInt(row.balance) >= 0n).toBe(true);
      expect(row.version).toBe(row.entries);
    }
    const anchorBalance = balances.rows.find((row) => row.id === wallets[2]!.id);
    expect(anchorBalance?.balance).toBe('9500');
    expect(anchorBalance?.entries).toBe(4); // OPENING, BET, REFUND e ROLLBACK.

    // Reconstrói o saldo também a partir das transações, sem consultar o ledger.
    const fromTransactions = await db.query<{ wallet_id: string; balance: string }>(`
      SELECT t.wallet_id::text, sum(CASE
        WHEN t.kind = 'BET' THEN -t.amount_cents::numeric
        WHEN t.kind IN ('OPENING', 'WIN', 'REFUND') THEN t.amount_cents::numeric
        WHEN t.kind = 'ROLLBACK' AND r.kind = 'BET' THEN t.amount_cents::numeric
        WHEN t.kind = 'ROLLBACK' THEN -t.amount_cents::numeric
        ELSE 0 END)::text AS balance
      FROM wager_transactions t
      LEFT JOIN wager_transactions r ON r.id = t.reference_transaction_id
      WHERE t.wallet_id = ANY($1::uuid[]) AND t.status = 'PROCESSED'
      GROUP BY t.wallet_id`, [walletIds]);
    for (const row of balances.rows) {
      expect(fromTransactions.rows.find((transaction) => transaction.wallet_id === row.id)?.balance)
        .toBe(row.balance);
    }

    const invalidLedger = await db.query(`SELECT l.id FROM wallet_ledger_entries l
      JOIN wager_transactions t ON t.id = l.transaction_id
      WHERE l.wallet_id = ANY($1::uuid[]) AND (t.status <> 'PROCESSED' OR t.kind = 'LOSS')`,
    [walletIds]);
    expect(invalidLedger.rows).toHaveLength(0);
    const doubleReversals = await db.query(`SELECT reference_transaction_id
      FROM wager_transactions WHERE wallet_id = ANY($1::uuid[])
        AND status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')
      GROUP BY reference_transaction_id HAVING count(*) > 1`, [walletIds]);
    expect(doubleReversals.rows).toHaveLength(0);

    const conflict = { ...bases[0]!, payload: {
      ...bases[0]!.payload, money: { amount: '0.01', currency: 'BRL' },
    } };
    await expect(submit(conflict)).rejects.toBeInstanceOf(IdempotencyConflictError);
  }), {
    seed: Number(process.env.PROPERTY_SEED ?? '20261129'),
    numRuns: Number(process.env.PROPERTY_RUNS ?? '30'),
  });
}, 90_000);
