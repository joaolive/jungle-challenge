import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { Money, MoneyProps } from '../domain/money';
import { WalletNotFoundError } from './get-wallet';
import { FinancialRepository } from './financial-repository';

export interface ReconciliationView {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

@Injectable()
export class ReconcileWallet {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
  ) {}

  async execute(id: string): Promise<ReconciliationView> {
    const em = this.orm.em.fork();
    return em.transactional(async (transaction) => {
      await this.repository.setReadOnlySnapshot(transaction);
      const wallet = await this.repository.wallet(transaction, id);
      if (!wallet) throw new WalletNotFoundError('Wallet not found');
      const total = await this.repository.ledgerTotal(transaction, id);
      const calculated = Money.fromCents(total.calculatedCents, wallet.balance.currency);
      return {
        walletId: id,
        storedBalance: wallet.balance.toJSON(),
        calculatedBalance: calculated.toJSON(),
        difference: wallet.balance.subtract(calculated).toJSON(),
        consistent: wallet.balance.equals(calculated),
        checkedEntries: total.entryCount,
      };
    });
  }
}
