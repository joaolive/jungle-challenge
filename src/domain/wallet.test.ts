import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, Money, MoneyOverflowError } from './money';
import {
  InsufficientFundsError,
  InvalidWalletMovementError,
  InvalidWalletStateError,
  Wallet,
} from './wallet';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const openedAt = '2026-11-28T00:00:00.000Z';
const movedAt = '2026-11-28T00:01:00.000Z';

const openWallet = (amount = '100.00'): Wallet => Wallet.open({
  id: 'wallet-1',
  playerId: 'player-1',
  balance: brl(amount),
  createdAt: openedAt,
});

describe('Wallet', () => {
  test('opens at version one with either zero or a positive initial balance', () => {
    const empty = openWallet('0.00');
    const funded = openWallet();

    expect(empty.version).toBe(1);
    expect(empty.balance.toJSON().amount).toBe('0.00');
    expect(funded.version).toBe(1);
    expect(funded.balance.toJSON().amount).toBe('100.00');
    expect(funded.createdAt).toBe(openedAt);
    expect(funded.updatedAt).toBe(openedAt);
    expect(Object.isFrozen(funded)).toBe(true);
  });

  test('debits exact cents and increments the version once', () => {
    const original = openWallet();
    const result = original.debit(brl('80.00'), movedAt);

    expect(result.movement).toEqual({
      direction: 'DEBIT',
      amount: brl('80.00'),
      balanceBefore: brl('100.00'),
      balanceAfter: brl('20.00'),
      walletVersion: 2,
    });
    expect(result.wallet.balance.toJSON().amount).toBe('20.00');
    expect(result.wallet.version).toBe(2);
    expect(result.wallet.updatedAt).toBe(movedAt);
    expect(original.balance.toJSON().amount).toBe('100.00');
    expect(original.version).toBe(1);
  });

  test('rejects a debit that would make the balance negative', () => {
    expect(() => openWallet().debit(brl('100.01'), movedAt))
      .toThrow(InsufficientFundsError);
  });

  test('credits exact cents and rejects bigint overflow', () => {
    const result = openWallet('0.00').credit(brl('0.01'), movedAt);

    expect(result.movement.direction).toBe('CREDIT');
    expect(result.movement.balanceBefore.toJSON().amount).toBe('0.00');
    expect(result.movement.balanceAfter.toJSON().amount).toBe('0.01');
    expect(result.wallet.version).toBe(2);
    expect(() => openWallet('92233720368547758.07').credit(brl('0.01'), movedAt))
      .toThrow(MoneyOverflowError);
  });

  test('rejects zero, negative, and foreign-currency movements', () => {
    const wallet = openWallet();
    const negative = brl('1.00').negate();
    const usd = Money.from({ amount: '1.00', currency: 'USD' });

    expect(() => wallet.debit(brl('0.00'), movedAt)).toThrow(InvalidWalletMovementError);
    expect(() => wallet.credit(negative, movedAt)).toThrow(InvalidWalletMovementError);
    expect(() => wallet.credit(usd, movedAt)).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit(usd, movedAt)).toThrow(CurrencyMismatchError);
  });

  test('rehydrates a persisted wallet without replaying a movement', () => {
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      balance: brl('20.00'),
      version: 7,
      createdAt: openedAt,
      updatedAt: movedAt,
    });

    expect(wallet.balance.toJSON().amount).toBe('20.00');
    expect(wallet.version).toBe(7);
    expect(wallet.id).toBe('wallet-1');
    expect(wallet.playerId).toBe('player-1');
  });

  test('rejects a negative opening balance and invalid persisted state', () => {
    expect(() => Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      balance: brl('1.00').negate(),
      createdAt: openedAt,
    })).toThrow(InvalidWalletStateError);

    expect(() => Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      balance: brl('0.00'),
      version: 0,
      createdAt: openedAt,
      updatedAt: openedAt,
    })).toThrow(InvalidWalletStateError);
  });
});
