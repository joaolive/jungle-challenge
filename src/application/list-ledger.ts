import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { MoneyProps } from '../domain/money';
import { GetWallet } from './get-wallet';
import { FinancialRepository } from './financial-repository';

export class InvalidLedgerCursorError extends Error {}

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
    if (encoded.length > 512 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new Error('Malformed cursor');
    }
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
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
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
    const entries = await this.repository.ledgerPage(em, walletId, limit + 1, cursor);
    const selected = entries.slice(0, limit);
    return {
      items: selected.map((entry) => ({
        id: entry.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        amount: entry.amount.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: entry.walletVersion,
        createdAt: entry.createdAt,
      })),
      nextCursor: entries.length > limit ? Buffer.from(JSON.stringify({
        walletId,
        createdAt: selected[selected.length - 1]!.createdAt,
        id: selected[selected.length - 1]!.id,
      })).toString('base64url') : null,
    };
  }
}
