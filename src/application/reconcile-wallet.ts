import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { Money, MoneyProps } from '../domain/money';
import { WalletNotFoundError, walletFromRow } from './get-wallet';

interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance_cents: string;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SumRow { calculated_cents: string; entry_count: string }

export interface ReconciliationView {
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  entryCount: number;
}

@Injectable()
export class ReconcileWallet {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}

  async execute(id: string): Promise<ReconciliationView> {
    const em = this.orm.em.fork();
    return em.transactional(async (transaction) => {
      const connection = transaction.getConnection();
      const context = transaction.getTransactionContext();
      await connection.execute('set transaction isolation level repeatable read read only',
        [], 'run', context);
      const wallets = await connection.execute<WalletRow>(
        'select * from wallets where id = ?', [id], 'all', context,
      ) as WalletRow[];
      if (wallets.length === 0) throw new WalletNotFoundError('Wallet not found');
      const wallet = walletFromRow(wallets[0]!);
      const totals = await connection.execute<SumRow>(`
        select coalesce(sum(case when direction = 'CREDIT' then amount_cents::numeric
          else -amount_cents::numeric end), 0)::text as calculated_cents,
          count(*)::text as entry_count
        from wallet_ledger_entries where wallet_id = ?`, [id], 'all', context) as SumRow[];
      const sum = totals[0]!;
      const calculated = Money.fromCents(sum.calculated_cents, wallet.balance.currency);
      return {
        storedBalance: wallet.balance.toJSON(),
        calculatedBalance: calculated.toJSON(),
        difference: wallet.balance.subtract(calculated).toJSON(),
        consistent: wallet.balance.equals(calculated),
        entryCount: Number(sum.entry_count),
      };
    });
  }
}
