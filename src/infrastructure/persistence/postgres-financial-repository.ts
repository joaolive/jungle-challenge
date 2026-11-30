import { EntityManager } from '@mikro-orm/core';
import { Injectable } from '@nestjs/common';
import { FinancialRepository, LedgerCursorPosition, LedgerTotal,
  DueReference } from '../../application/financial-repository';
import { IntegrationEvent } from '../../domain/integration-events';
import { Money } from '../../domain/money';
import { WalletLedgerEntry } from '../../domain/wallet-ledger-entry';
import { WagerTransaction, WagerTransactionState } from '../../domain/wager-transaction';
import { Wallet } from '../../domain/wallet';
import { WagerRecord, WalletRecord } from './financial-records';

interface WalletRow {
  id: string; player_id: string; currency: string; balance_cents: string;
  version: number; created_at: Date | string; updated_at: Date | string;
}

interface WagerRow {
  id: string; provider_id: string | null; external_transaction_id: string | null;
  idempotency_key: string | null; payload_hash: string | null; player_id: string;
  wallet_id: string; round_id: string | null; game_id: string | null;
  kind: WagerTransactionState['kind']; amount_cents: string; currency: string;
  reference_external_transaction_id: string | null; reference_transaction_id: string | null;
  status: WagerTransactionState['status']; failure_code: string | null;
  result_balance_cents: string | null; processed_at: Date | string | null;
  retry_count: number; next_attempt_at: Date | string | null;
  expires_at: Date | string | null; created_at: Date | string;
}

interface LedgerRow {
  id: string; wallet_id: string; transaction_id: string; wallet_version: number;
  currency: string; direction: 'CREDIT' | 'DEBIT'; amount_cents: string;
  balance_before_cents: string; balance_after_cents: string; created_at_exact: string;
}

const cents = (money: Money): string => money.toJSON().amount.replace('.', '');
const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

function walletFromRow(row: WalletRow): Wallet {
  return Wallet.rehydrate({
    id: row.id, playerId: row.player_id,
    balance: Money.fromCents(row.balance_cents, row.currency),
    version: row.version, createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!,
  });
}

function wagerFromRow(row: WagerRow, walletCurrency: string): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id, providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    idempotencyKey: row.idempotency_key, payloadHash: row.payload_hash,
    playerId: row.player_id, walletId: row.wallet_id,
    roundId: row.round_id, gameId: row.game_id, kind: row.kind,
    money: Money.fromCents(row.amount_cents, row.currency),
    referenceExternalTransactionId: row.reference_external_transaction_id,
    referenceTransactionId: row.reference_transaction_id,
    status: row.status, failureCode: row.failure_code,
    resultBalance: row.result_balance_cents === null
      ? null : Money.fromCents(row.result_balance_cents, walletCurrency),
    processedAt: iso(row.processed_at), retryCount: row.retry_count,
    nextAttemptAt: iso(row.next_attempt_at), expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at)!,
  });
}

function wagerFromRecord(row: WagerRecord, walletCurrency: string): WagerTransaction {
  return wagerFromRow({
    id: row.id, provider_id: row.providerId,
    external_transaction_id: row.externalTransactionId,
    idempotency_key: row.idempotencyKey, payload_hash: row.payloadHash,
    player_id: row.playerId, wallet_id: row.walletId,
    round_id: row.roundId, game_id: row.gameId,
    kind: row.kind as WagerTransactionState['kind'],
    amount_cents: row.amountCents, currency: row.currency,
    reference_external_transaction_id: row.referenceExternalTransactionId,
    reference_transaction_id: row.referenceTransactionId,
    status: row.status as WagerTransactionState['status'],
    failure_code: row.failureCode, result_balance_cents: row.resultBalanceCents,
    processed_at: row.processedAt, retry_count: row.retryCount,
    next_attempt_at: row.nextAttemptAt, expires_at: row.expiresAt,
    created_at: row.createdAt,
  }, walletCurrency);
}

@Injectable()
export class PostgresFinancialRepository extends FinancialRepository {
  private async query<T>(em: EntityManager, sql: string, params: unknown[] = []): Promise<T[]> {
    return em.getConnection().execute<T>(sql, params, 'all', em.getTransactionContext()) as Promise<T[]>;
  }

  private async run(em: EntityManager, sql: string, params: unknown[] = []): Promise<void> {
    await em.getConnection().execute(sql, params, 'run', em.getTransactionContext());
  }

  async wallet(em: EntityManager, id: string, lock = false): Promise<Wallet | null> {
    if (lock) {
      const rows = await this.query<WalletRow>(em,
        'select * from wallets where id = ? for update', [id]);
      return rows[0] ? walletFromRow(rows[0]) : null;
    }
    const record = await em.findOne(WalletRecord, id);
    return record ? Wallet.rehydrate({
      id: record.id, playerId: record.playerId,
      balance: Money.fromCents(record.balanceCents, record.currency),
      version: record.version,
      createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString(),
    }) : null;
  }

  private async fromWagerRecord(em: EntityManager,
    record: WagerRecord | null): Promise<WagerTransaction | null> {
    if (!record) return null;
    const wallet = await this.wallet(em, record.walletId);
    if (!wallet) throw new Error('Wager references a missing wallet');
    return wagerFromRecord(record, wallet.balance.currency);
  }

  async wagerById(em: EntityManager, id: string, lock = false): Promise<WagerTransaction | null> {
    if (!lock) return this.fromWagerRecord(em, await em.findOne(WagerRecord, id));
    const rows = await this.query<WagerRow>(em,
      'select * from wager_transactions where id = ? for update', [id]);
    if (!rows[0]) return null;
    const wallet = await this.wallet(em, rows[0].wallet_id);
    if (!wallet) throw new Error('Wager references a missing wallet');
    return wagerFromRow(rows[0], wallet.balance.currency);
  }

  async wagerByExternal(em: EntityManager, providerId: string,
    externalId: string): Promise<WagerTransaction | null> {
    return this.fromWagerRecord(em, await em.findOne(WagerRecord, {
      providerId, externalTransactionId: externalId,
    }));
  }

  async wagerByKey(em: EntityManager, idempotencyKey: string): Promise<WagerTransaction | null> {
    return this.fromWagerRecord(em, await em.findOne(WagerRecord, { idempotencyKey }));
  }

  async hasProcessedReversal(em: EntityManager, referenceId: string): Promise<boolean> {
    const rows = await this.query<{ id: string }>(em, `select id from wager_transactions
      where reference_transaction_id = ? and status = 'PROCESSED'
        and kind in ('REFUND', 'ROLLBACK') limit 1`, [referenceId]);
    return rows.length > 0;
  }

  async dueReferences(em: EntityManager): Promise<DueReference[]> {
    const rows = await this.query<{ id: string; wallet_id: string }>(em, `
      select id, wallet_id from wager_transactions
      where status = 'PENDING_REFERENCE' and next_attempt_at <= now()
      order by next_attempt_at, id limit 25`);
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  async deferFailedReference(em: EntityManager, id: string): Promise<void> {
    await this.run(em, `update wager_transactions
      set next_attempt_at = now()
        + least(5 * (1 << least(retry_count, 6)), 300) * interval '1 second',
        retry_count = retry_count + 1
      where id = ? and status = 'PENDING_REFERENCE'`, [id]);
  }

  async ledgerPage(em: EntityManager, walletId: string, limit: number,
    cursor: LedgerCursorPosition | null): Promise<WalletLedgerEntry[]> {
    const rows = await this.query<LedgerRow>(em, `select *,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        as created_at_exact from wallet_ledger_entries
      where wallet_id = ?
      ${cursor === null ? '' : 'and (created_at, id) < (?, ?::uuid)'}
      order by created_at desc, id desc limit ?`, cursor === null
      ? [walletId, limit] : [walletId, cursor.createdAt, cursor.id, limit]);
    return rows.map((row) => WalletLedgerEntry.rehydrate({
      id: row.id, walletId: row.wallet_id, transactionId: row.transaction_id,
      walletVersion: row.wallet_version, direction: row.direction,
      amount: Money.fromCents(row.amount_cents, row.currency),
      balanceBefore: Money.fromCents(row.balance_before_cents, row.currency),
      balanceAfter: Money.fromCents(row.balance_after_cents, row.currency),
      createdAt: row.created_at_exact,
    }));
  }

  async ledgerTotal(em: EntityManager, walletId: string): Promise<LedgerTotal> {
    const rows = await this.query<{ calculated_cents: string; entry_count: string }>(em, `
      select coalesce(sum(case when direction = 'CREDIT' then amount_cents::numeric
        else -amount_cents::numeric end), 0)::text as calculated_cents,
        count(*)::text as entry_count
      from wallet_ledger_entries where wallet_id = ?`, [walletId]);
    return { calculatedCents: rows[0]!.calculated_cents, entryCount: Number(rows[0]!.entry_count) };
  }

  async setReadOnlySnapshot(em: EntityManager): Promise<void> {
    await this.run(em, 'set transaction isolation level repeatable read read only');
  }

  async insertWallet(em: EntityManager, wallet: Wallet): Promise<void> {
    await this.run(em, `insert into wallets
      (id, player_id, currency, balance_cents, version, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?)`,
    [wallet.id, wallet.playerId, wallet.balance.currency, cents(wallet.balance),
      wallet.version, wallet.createdAt, wallet.updatedAt]);
  }

  async updateWallet(em: EntityManager, wallet: Wallet): Promise<void> {
    await this.run(em, `update wallets
      set balance_cents = ?, version = ?, updated_at = ? where id = ?`,
    [cents(wallet.balance), wallet.version, wallet.updatedAt, wallet.id]);
  }

  async insertWager(em: EntityManager, wager: WagerTransaction): Promise<void> {
    const state = wager.state;
    await this.run(em, `insert into wager_transactions
      (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
       reference_external_transaction_id, reference_transaction_id, status,
       failure_code, result_balance_cents, processed_at, retry_count,
       next_attempt_at, expires_at, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [state.id, state.providerId, state.externalTransactionId, state.idempotencyKey,
      state.payloadHash, state.playerId, state.walletId, state.roundId, state.gameId,
      state.kind, cents(state.money), state.money.currency,
      state.referenceExternalTransactionId, state.referenceTransactionId, state.status,
      state.failureCode, state.resultBalance === null ? null : cents(state.resultBalance),
      state.processedAt, state.retryCount, state.nextAttemptAt,
      state.expiresAt, state.createdAt]);
  }

  async finishWager(em: EntityManager, wager: WagerTransaction): Promise<void> {
    const state = wager.state;
    await this.run(em, `update wager_transactions
      set status = ?, failure_code = ?, result_balance_cents = ?, processed_at = ?,
        reference_transaction_id = ?, next_attempt_at = null where id = ?`,
    [state.status, state.failureCode,
      state.resultBalance === null ? null : cents(state.resultBalance),
      state.processedAt, state.referenceTransactionId, state.id]);
  }

  async rescheduleWager(em: EntityManager, wager: WagerTransaction): Promise<void> {
    const state = wager.state;
    await this.run(em, `update wager_transactions
      set retry_count = ?, next_attempt_at = ? where id = ?`,
    [state.retryCount, state.nextAttemptAt, state.id]);
  }

  async insertLedger(em: EntityManager, entry: WalletLedgerEntry): Promise<void> {
    await this.run(em, `insert into wallet_ledger_entries
      (id, wallet_id, transaction_id, wallet_version, currency, direction,
       amount_cents, balance_before_cents, balance_after_cents, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [entry.id, entry.walletId, entry.transactionId, entry.walletVersion,
      entry.amount.currency, entry.direction, cents(entry.amount),
      cents(entry.balanceBefore), cents(entry.balanceAfter), entry.createdAt]);
  }

  async insertOutbox(em: EntityManager, event: IntegrationEvent<object>): Promise<void> {
    await this.run(em, `insert into outbox_messages
      (id, aggregate_id, event_type, payload, occurred_at)
      values (?, ?, ?, ?::jsonb, ?)`,
    [event.eventId, event.aggregateId, event.eventType, JSON.stringify(event), event.occurredAt]);
  }

  async insertOrGetInboxHash(em: EntityManager, consumerName: string,
    messageId: string, hash: string): Promise<string> {
    await this.run(em, `insert into inbox_messages
      (consumer_name, message_id, payload_hash)
      values (?, ?, ?) on conflict (consumer_name, message_id) do nothing`,
    [consumerName, messageId, hash]);
    const rows = await this.query<{ payload_hash: string }>(em, `
      select payload_hash from inbox_messages
      where consumer_name = ? and message_id = ?`, [consumerName, messageId]);
    return rows[0]!.payload_hash;
  }
}
