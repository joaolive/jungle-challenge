import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { MoneyProps } from '../domain/money';
import { WagerKind, WagerStatus, WagerTransaction } from '../domain/wager-transaction';
import { FinancialRepository } from './financial-repository';

export class TransactionNotFoundError extends Error {}

export interface WagerTransactionView {
  transactionId: string;
  providerId: string | null;
  externalTransactionId: string | null;
  playerId: string;
  walletId: string;
  roundId: string | null;
  gameId: string | null;
  kind: WagerKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  status: WagerStatus;
  failureCode?: string;
  balance?: MoneyProps;
  createdAt: string;
  processedAt?: string;
}

function view(transaction: WagerTransaction): WagerTransactionView {
  const state = transaction.state;
  return {
    transactionId: state.id,
    providerId: state.providerId,
    externalTransactionId: state.externalTransactionId,
    playerId: state.playerId,
    walletId: state.walletId,
    roundId: state.roundId,
    gameId: state.gameId,
    kind: state.kind,
    money: state.money.toJSON(),
    ...(state.referenceExternalTransactionId === null ? {}
      : { referenceExternalTransactionId: state.referenceExternalTransactionId }),
    status: state.status,
    ...(state.failureCode === null ? {} : { failureCode: state.failureCode }),
    ...(state.resultBalance === null ? {} : { balance: state.resultBalance.toJSON() }),
    createdAt: state.createdAt,
    ...(state.processedAt === null ? {} : { processedAt: state.processedAt }),
  };
}

@Injectable()
export class GetWagerTransaction {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
  ) {}

  async byId(id: string): Promise<WagerTransactionView> {
    const em = this.orm.em.fork();
    const transaction = await this.repository.wagerById(em, id);
    if (!transaction) throw new TransactionNotFoundError('Transaction not found');
    return view(transaction);
  }

  async byExternal(providerId: string, externalId: string): Promise<WagerTransactionView> {
    const em = this.orm.em.fork();
    const transaction = await this.repository.wagerByExternal(em, providerId, externalId);
    if (!transaction) throw new TransactionNotFoundError('Transaction not found');
    return view(transaction);
  }
}
