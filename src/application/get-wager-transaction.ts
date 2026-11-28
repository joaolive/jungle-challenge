import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { MoneyProps } from '../domain/money';
import { WagerKind, WagerStatus, WagerTransaction } from '../domain/wager-transaction';
import { WagerRow, wagerFromRow } from './process-wager';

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
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async byId(id: string): Promise<WagerTransactionView> {
    const em = this.orm.em.fork();
    const rows = await em.getConnection().execute<WagerRow>(
      'select * from wager_transactions where id = ?', [id], 'all',
      em.getTransactionContext()) as WagerRow[];
    if (rows.length === 0) throw new TransactionNotFoundError('Transaction not found');
    return view(wagerFromRow(rows[0]!));
  }

  async byExternal(providerId: string, externalId: string): Promise<WagerTransactionView> {
    const em = this.orm.em.fork();
    const rows = await em.getConnection().execute<WagerRow>(`
      select * from wager_transactions
      where provider_id = ? and external_transaction_id = ?`,
    [providerId, externalId], 'all', em.getTransactionContext()) as WagerRow[];
    if (rows.length === 0) throw new TransactionNotFoundError('Transaction not found');
    return view(wagerFromRow(rows[0]!));
  }
}
