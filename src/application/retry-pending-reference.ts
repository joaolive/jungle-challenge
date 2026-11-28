import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { Money } from '../domain/money';
import { settleWager } from '../domain/settle-wager';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WalletBalanceChanged, WagerTransactionProcessed,
  WagerTransactionRejected } from '../domain/integration-events';
import { WalletRow, walletFromRow } from './get-wallet';
import { WagerRow, wagerFromRow } from './process-wager';

const cents = (money: Money): string => money.toJSON().amount.replace('.', '');

@Injectable()
export class RetryPendingReference {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async runDueOnce(): Promise<number> {
    const em = this.orm.em.fork();
    const due = await em.getConnection().execute<{ id: string; wallet_id: string }>(`
      select id, wallet_id from wager_transactions
      where status = 'PENDING_REFERENCE' and next_attempt_at <= now()
      order by next_attempt_at, id limit 25`, [], 'all') as Array<{ id: string; wallet_id: string }>;
    let handled = 0;
    for (const item of due) {
      if (await this.retryOne(item.id, item.wallet_id)) handled += 1;
    }
    return handled;
  }

  private async retryOne(id: string, walletId: string): Promise<boolean> {
    return this.orm.em.fork().transactional(async (em) => {
      const connection = em.getConnection();
      const context = em.getTransactionContext();
      const wallets = await connection.execute<WalletRow>(
        'select * from wallets where id = ? for update',
        [walletId], 'all', context) as WalletRow[];
      if (wallets.length === 0) return false;
      const rows = await connection.execute<WagerRow>(
        `select t.*, w.currency as wallet_currency
         from wager_transactions t join wallets w on w.id = t.wallet_id
         where t.id = ? for update of t`,
        [id], 'all', context) as WagerRow[];
      const row = rows[0];
      if (!row || row.status !== 'PENDING_REFERENCE'
        || row.next_attempt_at === null
        || new Date(row.next_attempt_at).getTime() > Date.now()) return false;
      const wallet = walletFromRow(wallets[0]!);
      const transaction = wagerFromRow(row);
      const externalReferenceId = transaction.state.referenceExternalTransactionId;
      const references = externalReferenceId === null ? []
        : await connection.execute<WagerRow>(`
          select t.*, w.currency as wallet_currency
          from wager_transactions t join wallets w on w.id = t.wallet_id
          where t.provider_id = ? and t.external_transaction_id = ?`,
        [row.provider_id, externalReferenceId], 'all', context) as WagerRow[];
      const reference = references.length === 0 ? null : wagerFromRow(references[0]!);
      const reversals = reference === null ? []
        : await connection.execute<{ id: string }>(`
          select id from wager_transactions
          where reference_transaction_id = ? and status = 'PROCESSED'
            and kind in ('REFUND', 'ROLLBACK') limit 1`,
        [reference.state.id], 'all', context) as Array<{ id: string }>;
      const now = new Date();
      const at = now.toISOString();
      const delay = Math.min(5_000 * 2 ** (transaction.state.retryCount + 1), 300_000);
      const settled = settleWager({
        wallet, transaction, reference,
        directReversalExists: reversals.length > 0,
        at,
        nextAttemptAt: new Date(now.getTime() + delay).toISOString(),
        expiresAt: transaction.state.expiresAt!,
      });
      const state = settled.transaction.state;
      if (state.status === 'PENDING_REFERENCE') {
        await connection.execute(`update wager_transactions
          set retry_count = ?, next_attempt_at = ? where id = ?`,
        [state.retryCount, state.nextAttemptAt, id], 'run', context);
        return true;
      }
      await connection.execute(`update wager_transactions
        set status = ?, failure_code = ?, result_balance_cents = ?, processed_at = ?,
          reference_transaction_id = ?, next_attempt_at = null where id = ?`,
      [state.status, state.failureCode,
        state.resultBalance === null ? null : cents(state.resultBalance),
        state.processedAt, state.referenceTransactionId, id], 'run', context);
      if (settled.movement !== null) {
        const ledger = WalletLedgerEntry.create({
          id: randomUUID(), walletId, transactionId: id,
          ...settled.movement, createdAt: at,
        });
        await connection.execute(`update wallets
          set balance_cents = ?, version = ?, updated_at = ? where id = ?`,
        [cents(settled.wallet.balance), settled.wallet.version, at, walletId], 'run', context);
        await connection.execute(`insert into wallet_ledger_entries
          (id, wallet_id, transaction_id, wallet_version, currency, direction,
           amount_cents, balance_before_cents, balance_after_cents, created_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [ledger.id, ledger.walletId, ledger.transactionId, ledger.walletVersion,
          ledger.amount.currency, ledger.direction, cents(ledger.amount),
          cents(ledger.balanceBefore), cents(ledger.balanceAfter), at],
        'run', context);
      }
      const metadata = { eventId: randomUUID(), correlationId: randomUUID(), occurredAt: at };
      const event = state.status === 'PROCESSED'
        ? WagerTransactionProcessed.create(metadata, settled.transaction)
        : WagerTransactionRejected.create(metadata, settled.transaction);
      const events = settled.movement === null ? [event] : [event,
        WalletBalanceChanged.create({ ...metadata, eventId: randomUUID() },
          walletId, id, settled.movement)];
      for (const integrationEvent of events) {
        await connection.execute(`insert into outbox_messages
          (id, aggregate_id, event_type, payload, occurred_at)
          values (?, ?, ?, ?::jsonb, ?)`,
        [integrationEvent.eventId, walletId, integrationEvent.eventType,
          JSON.stringify(integrationEvent), at], 'run', context);
      }
      return true;
    });
  }
}
