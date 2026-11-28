import { Inject, Injectable } from '@nestjs/common';
import { MikroORM, UniqueConstraintViolationException } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { Money, MoneyProps } from '../domain/money';
import { Wallet } from '../domain/wallet';
import { WagerTransaction } from '../domain/wager-transaction';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WalletBalanceChanged, WagerTransactionProcessed } from '../domain/integration-events';
import { FinancialRepository } from './financial-repository';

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

@Injectable()
export class OpenWallet {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
  ) {}

  async execute(input: OpenWalletInput): Promise<OpenWalletOutput> {
    const at = new Date().toISOString();
    const wallet = Wallet.open({
      id: randomUUID(), playerId: input.playerId,
      balance: input.initialBalance, createdAt: at,
    });
    const em = this.orm.em.fork();
    try {
      await em.transactional(async (transaction) => {
      await this.repository.insertWallet(transaction, wallet);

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
      await this.repository.insertWager(transaction, opening);
      await this.repository.insertLedger(transaction, ledger);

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
        await this.repository.insertOutbox(transaction, event);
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
