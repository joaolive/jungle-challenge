import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { MoneyProps } from '../domain/money';
import { Wallet } from '../domain/wallet';
import { FinancialRepository } from './financial-repository';

export class WalletNotFoundError extends Error {}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export function walletView(wallet: Wallet): WalletView {
  return { id: wallet.id, playerId: wallet.playerId,
    balance: wallet.balance.toJSON(), version: wallet.version };
}

@Injectable()
export class GetWallet {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
  ) {}

  async execute(id: string): Promise<WalletView> {
    const em = this.orm.em.fork();
    const wallet = await this.repository.wallet(em, id);
    if (!wallet) throw new WalletNotFoundError('Wallet not found');
    return walletView(wallet);
  }
}
