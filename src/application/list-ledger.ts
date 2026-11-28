import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { Money, MoneyProps } from '../domain/money';
import { GetWallet } from './get-wallet';

export class InvalidLedgerCursorError extends Error {}

interface LedgerRow {
  id: string;
  transaction_id: string;
  direction: 'CREDIT' | 'DEBIT';
  amount_cents: string;
  balance_before_cents: string;
  balance_after_cents: string;
  currency: string;
  wallet_version: number;
  created_at: Date | string;
}

export interface LedgerItem {
  id: string;
  transactionId: string;
  direction: 'CREDIT' | 'DEBIT';
  amount: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
  createdAt: string;
}

export interface LedgerPage { items: LedgerItem[]; nextCursor: string | null }
interface Cursor { walletId: string; createdAt: string; id: string }

function decodeCursor(encoded: string, walletId: string): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('Malformed cursor');
    const decoded = Buffer.from(encoded, 'base64url');
    if (decoded.toString('base64url') !== encoded) throw new Error('Malformed cursor');
    const value = JSON.parse(decoded.toString('utf8')) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Malformed cursor');
    }
    const cursor = value as Record<string, unknown>;
    if (Object.keys(cursor).length !== 3 || cursor.walletId !== walletId
      || typeof cursor.createdAt !== 'string' || typeof cursor.id !== 'string'
      || Number.isNaN(Date.parse(cursor.createdAt))
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cursor.id)) {
      throw new Error('Malformed cursor');
    }
    return cursor as unknown as Cursor;
  } catch {
    throw new InvalidLedgerCursorError('Invalid ledger cursor');
  }
}

@Injectable()
export class ListLedger {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    private readonly getWallet: GetWallet,
  ) {}

  async execute(walletId: string, limitText?: string, cursorText?: string): Promise<LedgerPage> {
    await this.getWallet.execute(walletId);
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (limitText !== undefined && !/^[1-9]\d*$/.test(limitText)
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidLedgerCursorError('Invalid ledger limit');
    }
    const cursor = cursorText === undefined ? null : decodeCursor(cursorText, walletId);
    const em = this.orm.em.fork();
    const rows = await em.getConnection().execute<LedgerRow>(`
      select * from wallet_ledger_entries
      where wallet_id = ?
      ${cursor === null ? '' : 'and (created_at, id) < (?, ?::uuid)'}
      order by created_at desc, id desc limit ?`,
    cursor === null ? [walletId, limit + 1]
      : [walletId, cursor.createdAt, cursor.id, limit + 1],
    'all', em.getTransactionContext()) as LedgerRow[];
    const selected = rows.slice(0, limit);
    return {
      items: selected.map((row) => ({
        id: row.id,
        transactionId: row.transaction_id,
        direction: row.direction,
        amount: Money.fromCents(row.amount_cents, row.currency).toJSON(),
        balanceBefore: Money.fromCents(row.balance_before_cents, row.currency).toJSON(),
        balanceAfter: Money.fromCents(row.balance_after_cents, row.currency).toJSON(),
        walletVersion: row.wallet_version,
        createdAt: new Date(row.created_at).toISOString(),
      })),
      nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({
        walletId,
        createdAt: new Date(selected[selected.length - 1]!.created_at).toISOString(),
        id: selected[selected.length - 1]!.id,
      })).toString('base64url') : null,
    };
  }
}
