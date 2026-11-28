import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { Money, MoneyProps } from '../domain/money';
import { Wallet } from '../domain/wallet';

export class WalletNotFoundError extends Error {}

export interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance_cents: string;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export function walletFromRow(row: WalletRow): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.player_id,
    balance: Money.fromCents(row.balance_cents, row.currency),
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  });
}

export function walletView(wallet: Wallet): WalletView {
  return { id: wallet.id, playerId: wallet.playerId,
    balance: wallet.balance.toJSON(), version: wallet.version };
}

@Injectable()
export class GetWallet {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async execute(id: string): Promise<WalletView> {
    const em = this.orm.em.fork();
    const rows = await em.getConnection().execute<WalletRow>(
      'select * from wallets where id = ?', [id], 'all', em.getTransactionContext(),
    ) as WalletRow[];
    if (rows.length === 0) throw new WalletNotFoundError('Wallet not found');
    return walletView(walletFromRow(rows[0]!));
  }
}
