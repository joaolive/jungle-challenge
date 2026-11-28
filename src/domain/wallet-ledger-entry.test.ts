import { describe, expect, test } from 'bun:test';
import { Money } from './money';
import { InvalidLedgerEntryError, WalletLedgerEntry, WalletLedgerEntryState } from './wallet-ledger-entry';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const base: WalletLedgerEntryState = {
  id: 'ledger-1',
  walletId: 'wallet-1',
  transactionId: 'transaction-1',
  direction: 'DEBIT',
  amount: brl('80.00'),
  balanceBefore: brl('100.00'),
  balanceAfter: brl('20.00'),
  walletVersion: 2,
  createdAt: '2026-11-28T00:00:00.000Z',
};

describe('WalletLedgerEntry', () => {
  test('captures an immutable debit with before, after, and wallet version', () => {
    const entry = WalletLedgerEntry.create(base);

    expect(entry.id).toBe('ledger-1');
    expect(entry.walletId).toBe('wallet-1');
    expect(entry.transactionId).toBe('transaction-1');
    expect(entry.direction).toBe('DEBIT');
    expect(entry.amount.toJSON().amount).toBe('80.00');
    expect(entry.balanceBefore.toJSON().amount).toBe('100.00');
    expect(entry.balanceAfter.toJSON().amount).toBe('20.00');
    expect(entry.walletVersion).toBe(2);
    expect(Object.isFrozen(entry)).toBe(true);
  });

  test('accepts opening credit at version one', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: 'CREDIT',
      amount: brl('100.00'),
      balanceBefore: brl('0.00'),
      balanceAfter: brl('100.00'),
      walletVersion: 1,
    });

    expect(entry.balanceAfter.toJSON().amount).toBe('100.00');
    expect(entry.walletVersion).toBe(1);
  });

  test('rejects a balance that does not match the direction and amount', () => {
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: brl('21.00') }))
      .toThrow(InvalidLedgerEntryError);
    expect(() => WalletLedgerEntry.create({ ...base, direction: 'CREDIT' }))
      .toThrow(InvalidLedgerEntryError);
  });

  test('rejects zero amount, currency mismatch, and invalid version', () => {
    expect(() => WalletLedgerEntry.create({ ...base, amount: brl('0.00') }))
      .toThrow(InvalidLedgerEntryError);
    expect(() => WalletLedgerEntry.create({
      ...base,
      amount: Money.from({ amount: '80.00', currency: 'USD' }),
    })).toThrow(InvalidLedgerEntryError);
    expect(() => WalletLedgerEntry.create({ ...base, walletVersion: 0 }))
      .toThrow(InvalidLedgerEntryError);
  });

  test('rehydrates a persisted entry without changing its values', () => {
    const entry = WalletLedgerEntry.rehydrate(base);

    expect(entry.createdAt).toBe(base.createdAt);
    expect(entry.balanceAfter.toJSON().amount).toBe('20.00');
  });
});
