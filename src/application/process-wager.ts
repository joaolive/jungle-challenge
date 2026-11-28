import { Inject, Injectable } from '@nestjs/common';
import { EntityManager, MikroORM, UniqueConstraintViolationException } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { Money, MoneyProps } from '../domain/money';
import { hashInboxPayload, hashWagerPayload, WagerPayload } from '../domain/payload-hash';
import { settleWager } from '../domain/settle-wager';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WagerTransaction, WagerTransactionState, WagerStatus } from '../domain/wager-transaction';
import { WalletBalanceChanged, WagerTransactionPendingReference,
  WagerTransactionProcessed, WagerTransactionRejected } from '../domain/integration-events';
import { WalletNotFoundError, WalletRow, walletFromRow } from './get-wallet';
import { isRetryableTransactionError } from './database-errors';

export class IdempotencyConflictError extends Error {}
export class ExternalTransactionConflictError extends Error {}
export class InboxMessageConflictError extends Error {}

export interface ProcessWagerInput {
  payload: WagerPayload;
  idempotencyKey: string;
  correlationId: string;
  delivery?: { consumerName: string; messageId: string };
}

export interface ProcessWagerResult {
  transactionId: string;
  status: WagerStatus;
  failureCode?: string;
  balance?: MoneyProps;
  idempotentReplay: boolean;
}

export interface WagerRow {
  id: string;
  provider_id: string | null;
  external_transaction_id: string | null;
  idempotency_key: string | null;
  payload_hash: string | null;
  player_id: string;
  wallet_id: string;
  round_id: string | null;
  game_id: string | null;
  kind: WagerTransactionState['kind'];
  amount_cents: string;
  currency: string;
  wallet_currency?: string;
  reference_external_transaction_id: string | null;
  reference_transaction_id: string | null;
  status: WagerStatus;
  failure_code: string | null;
  result_balance_cents: string | null;
  processed_at: Date | string | null;
  retry_count: number;
  next_attempt_at: Date | string | null;
  expires_at: Date | string | null;
  created_at: Date | string;
}

const cents = (money: Money): string => money.toJSON().amount.replace('.', '');
const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

export function wagerFromRow(row: WagerRow): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    playerId: row.player_id,
    walletId: row.wallet_id,
    roundId: row.round_id,
    gameId: row.game_id,
    kind: row.kind,
    money: Money.fromCents(row.amount_cents, row.currency),
    referenceExternalTransactionId: row.reference_external_transaction_id,
    referenceTransactionId: row.reference_transaction_id,
    status: row.status,
    failureCode: row.failure_code,
    resultBalance: row.result_balance_cents === null
      ? null : Money.fromCents(row.result_balance_cents, row.wallet_currency ?? row.currency),
    processedAt: iso(row.processed_at),
    retryCount: row.retry_count,
    nextAttemptAt: iso(row.next_attempt_at),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at)!,
  });
}

function result(transaction: WagerTransaction, idempotentReplay: boolean): ProcessWagerResult {
  const state = transaction.state;
  return {
    transactionId: state.id,
    status: state.status,
    ...(state.failureCode === null ? {} : { failureCode: state.failureCode }),
    ...(state.resultBalance === null ? {} : { balance: state.resultBalance.toJSON() }),
    idempotentReplay,
  };
}

@Injectable()
export class ProcessWager {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async execute(input: ProcessWagerInput, retryAttempt = 0): Promise<ProcessWagerResult> {
    const hash = hashWagerPayload(input.payload);
    const preexisting = input.delivery ? null
      : await this.findExisting(this.orm.em.fork(), input, hash);
    if (preexisting) return preexisting;

    try {
      return await this.orm.em.fork().transactional(async (em) => {
        const connection = em.getConnection();
        const context = em.getTransactionContext();
        if (input.delivery) await this.recordInbox(em, input);
        const rows = await connection.execute<WalletRow>(
          'select * from wallets where id = ? for update',
          [input.payload.walletId], 'all', context) as WalletRow[];
        if (rows.length === 0) throw new WalletNotFoundError('Wallet not found');
        const existing = await this.findExisting(em, input, hash);
        if (existing) return existing;

        const wallet = walletFromRow(rows[0]!);
        const now = new Date();
        const at = now.toISOString();
        const money = Money.from(input.payload.money);
        const transaction = WagerTransaction.start({
          id: randomUUID(), providerId: input.payload.providerId,
          externalTransactionId: input.payload.externalTransactionId,
          idempotencyKey: input.idempotencyKey, payloadHash: hash,
          playerId: input.payload.playerId, walletId: input.payload.walletId,
          roundId: input.payload.roundId, gameId: input.payload.gameId,
          kind: input.payload.kind, money,
          referenceExternalTransactionId: input.payload.referenceExternalTransactionId ?? null,
          createdAt: at,
        });
        const referenceExternalId = transaction.state.referenceExternalTransactionId;
        const referenceRows = referenceExternalId === null ? []
          : await connection.execute<WagerRow>(`
            select t.*, w.currency as wallet_currency
            from wager_transactions t join wallets w on w.id = t.wallet_id
            where t.provider_id = ? and t.external_transaction_id = ?`,
          [input.payload.providerId, referenceExternalId], 'all', context) as WagerRow[];
        const reference = referenceRows.length === 0 ? null : wagerFromRow(referenceRows[0]!);
        const reversalRows = reference === null ? []
          : await connection.execute<{ id: string }>(`
            select id from wager_transactions
            where reference_transaction_id = ? and status = 'PROCESSED'
              and kind in ('REFUND', 'ROLLBACK') limit 1`,
          [reference.state.id], 'all', context) as Array<{ id: string }>;
        const settled = settleWager({
          wallet, transaction, reference,
          directReversalExists: reversalRows.length > 0,
          at,
          nextAttemptAt: new Date(now.getTime() + 5_000).toISOString(),
          expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
        });
        const state = settled.transaction.state;
        await connection.execute(`insert into wager_transactions
          (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           player_id, wallet_id, round_id, game_id, kind, amount_cents, currency,
           reference_external_transaction_id, reference_transaction_id, status,
           failure_code, result_balance_cents, processed_at, retry_count,
           next_attempt_at, expires_at, created_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [state.id, state.providerId, state.externalTransactionId, state.idempotencyKey,
          state.payloadHash, state.playerId, state.walletId, state.roundId, state.gameId,
          state.kind, cents(state.money), state.money.currency,
          state.referenceExternalTransactionId, state.referenceTransactionId,
          state.status, state.failureCode,
          state.resultBalance === null ? null : cents(state.resultBalance),
          state.processedAt, state.retryCount, state.nextAttemptAt,
          state.expiresAt, state.createdAt], 'run', context);

        if (settled.movement !== null) {
          const movement = settled.movement;
          const ledger = WalletLedgerEntry.create({
            id: randomUUID(), walletId: wallet.id,
            transactionId: state.id, ...movement, createdAt: at,
          });
          await connection.execute(`update wallets
            set balance_cents = ?, version = ?, updated_at = ? where id = ?`,
          [cents(settled.wallet.balance), settled.wallet.version, at, wallet.id], 'run', context);
          await connection.execute(`insert into wallet_ledger_entries
            (id, wallet_id, transaction_id, wallet_version, currency, direction,
             amount_cents, balance_before_cents, balance_after_cents, created_at)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ledger.id, ledger.walletId, ledger.transactionId, ledger.walletVersion,
            ledger.amount.currency, ledger.direction, cents(ledger.amount),
            cents(ledger.balanceBefore), cents(ledger.balanceAfter), ledger.createdAt],
          'run', context);
        }

        const metadata = { correlationId: input.correlationId, occurredAt: at };
        const event = state.status === 'PROCESSED'
          ? WagerTransactionProcessed.create({ ...metadata, eventId: randomUUID() }, settled.transaction)
          : state.status === 'REJECTED'
            ? WagerTransactionRejected.create({ ...metadata, eventId: randomUUID() }, settled.transaction)
            : WagerTransactionPendingReference.create({ ...metadata, eventId: randomUUID() }, settled.transaction);
        const events = settled.movement === null ? [event] : [event,
          WalletBalanceChanged.create({ ...metadata, eventId: randomUUID() },
            wallet.id, state.id, settled.movement)];
        for (const integrationEvent of events) {
          await connection.execute(`insert into outbox_messages
            (id, aggregate_id, event_type, payload, occurred_at)
            values (?, ?, ?, ?::jsonb, ?)`,
          [integrationEvent.eventId, integrationEvent.aggregateId,
            integrationEvent.eventType, JSON.stringify(integrationEvent), at], 'run', context);
        }
        return result(settled.transaction, false);
      });
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException
        || (typeof error === 'object' && error !== null && 'code' in error
          && error.code === '23505')) {
        const existing = await this.findExisting(this.orm.em.fork(), input, hash);
        if (existing) {
          if (input.delivery) {
            await this.orm.em.fork().transactional((em) => this.recordInbox(em, input));
          }
          return existing;
        }
      }
      if (isRetryableTransactionError(error) && retryAttempt < 2) {
        const jitterMs = 10 + Math.floor(Math.random() * 20) * (retryAttempt + 1);
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
        return this.execute(input, retryAttempt + 1);
      }
      throw error;
    }
  }

  private async recordInbox(em: EntityManager, input: ProcessWagerInput): Promise<void> {
    const delivery = input.delivery;
    if (!delivery) return;
    const connection = em.getConnection();
    const context = em.getTransactionContext();
    const hash = hashInboxPayload(input.payload, input.idempotencyKey);
    await connection.execute(`insert into inbox_messages
      (consumer_name, message_id, payload_hash)
      values (?, ?, ?) on conflict (consumer_name, message_id) do nothing`,
    [delivery.consumerName, delivery.messageId, hash], 'run', context);
    const rows = await connection.execute<{ payload_hash: string }>(`
      select payload_hash from inbox_messages
      where consumer_name = ? and message_id = ?`,
    [delivery.consumerName, delivery.messageId], 'all', context) as Array<{ payload_hash: string }>;
    if (rows[0]?.payload_hash !== hash) {
      throw new InboxMessageConflictError('SQS message ID has a different payload');
    }
  }

  private async findExisting(
    em: EntityManager, input: ProcessWagerInput, hash: string,
  ): Promise<ProcessWagerResult | null> {
    const rows = await em.getConnection().execute<WagerRow>(`
      select t.*, w.currency as wallet_currency
      from wager_transactions t join wallets w on w.id = t.wallet_id
      where t.idempotency_key = ?
        or (t.provider_id = ? and t.external_transaction_id = ?)`,
    [input.idempotencyKey, input.payload.providerId,
      input.payload.externalTransactionId], 'all', em.getTransactionContext()) as WagerRow[];
    const byKey = rows.find((row) => row.idempotency_key === input.idempotencyKey);
    if (byKey) {
      if (byKey.payload_hash !== hash) {
        throw new IdempotencyConflictError('Idempotency key has a different payload');
      }
      return result(wagerFromRow(byKey), true);
    }
    if (rows.length > 0) {
      throw new ExternalTransactionConflictError('External transaction ID already exists');
    }
    return null;
  }
}
