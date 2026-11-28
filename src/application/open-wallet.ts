import { Inject, Injectable } from '@nestjs/common';
import { MikroORM, UniqueConstraintViolationException } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { Money, MoneyProps } from '../domain/money';
import { Wallet } from '../domain/wallet';
import { WagerTransaction } from '../domain/wager-transaction';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WalletBalanceChanged, WagerTransactionProcessed } from '../domain/integration-events';

export interface OpenWalletInput {
  playerId: string;
  initialBalance: Money;
  correlationId: string;
}

export interface OpenWalletOutput {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export class WalletAlreadyExistsError extends Error {}

const cents = (money: Money): string => money.toJSON().amount.replace('.', '');

@Injectable()
export class OpenWallet {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async execute(input: OpenWalletInput): Promise<OpenWalletOutput> {
    const at = new Date().toISOString();
    const wallet = Wallet.open({
      id: randomUUID(), playerId: input.playerId,
      balance: input.initialBalance, createdAt: at,
    });
    const em = this.orm.em.fork();
    try {
      await em.transactional(async (transaction) => {
      const connection = transaction.getConnection();
      const context = transaction.getTransactionContext();
      await connection.execute(`insert into wallets
        (id, player_id, currency, balance_cents, version, created_at, updated_at)
        values (?, ?, ?, ?, 1, ?, ?)`,
      [wallet.id, wallet.playerId, wallet.balance.currency, cents(wallet.balance), at, at], 'run', context);

      if (wallet.balance.isZero()) return;

      const opening = WagerTransaction.opening({
        id: randomUUID(), playerId: wallet.playerId, walletId: wallet.id,
        money: wallet.balance, at,
      });
      const ledger = WalletLedgerEntry.create({
        id: randomUUID(), walletId: wallet.id, transactionId: opening.state.id,
        direction: 'CREDIT', amount: wallet.balance,
        balanceBefore: Money.zero(wallet.balance.currency),
        balanceAfter: wallet.balance, walletVersion: 1, createdAt: at,
      });
      await connection.execute(`insert into wager_transactions
        (id, player_id, wallet_id, kind, amount_cents, currency, status,
         result_balance_cents, processed_at, created_at)
        values (?, ?, ?, 'OPENING', ?, ?, 'PROCESSED', ?, ?, ?)`,
      [opening.state.id, wallet.playerId, wallet.id, cents(wallet.balance),
        wallet.balance.currency, cents(wallet.balance), at, at], 'run', context);
      await connection.execute(`insert into wallet_ledger_entries
        (id, wallet_id, transaction_id, wallet_version, currency, direction,
         amount_cents, balance_before_cents, balance_after_cents, created_at)
        values (?, ?, ?, 1, ?, 'CREDIT', ?, 0, ?, ?)`,
      [ledger.id, wallet.id, opening.state.id, wallet.balance.currency,
        cents(wallet.balance), cents(wallet.balance), at], 'run', context);

      const metadata = { correlationId: input.correlationId, occurredAt: at };
      const processed = WagerTransactionProcessed.create({
        ...metadata, eventId: randomUUID(),
      }, opening);
      const changed = WalletBalanceChanged.create({
        ...metadata, eventId: randomUUID(),
      }, wallet.id, opening.state.id, {
        direction: 'CREDIT', amount: wallet.balance,
        balanceBefore: Money.zero(wallet.balance.currency),
        balanceAfter: wallet.balance, walletVersion: 1,
      });
      for (const event of [processed, changed]) {
        await connection.execute(`insert into outbox_messages
          (id, aggregate_id, event_type, payload, occurred_at)
          values (?, ?, ?, ?::jsonb, ?)`,
        [event.eventId, event.aggregateId, event.eventType,
          JSON.stringify(event), event.occurredAt], 'run', context);
      }
      });
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException
        || (typeof error === 'object' && error !== null && 'code' in error
          && error.code === '23505')) {
        throw new WalletAlreadyExistsError('Player already has a wallet in this currency');
      }
      throw error;
    }

    return { id: wallet.id, playerId: wallet.playerId,
      balance: wallet.balance.toJSON(), version: wallet.version };
  }
}
