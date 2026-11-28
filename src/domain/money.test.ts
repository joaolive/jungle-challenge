import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, Money, MoneyOverflowError } from './money';

describe('Money', () => {
  test('round-trips a decimal string without floating-point conversion', () => {
    const money = Money.from({ amount: '25.00', currency: 'BRL' });

    expect(money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
  });

  test('rejects malformed amounts instead of rounding or coercing them', () => {
    for (const amount of [
      '', 'NaN', 'Infinity', '1e3', '25.000', '-1.00', '+1.00',
      ' 25.00', '025.00', '25', '25,00',
    ]) {
      expect(() => Money.from({ amount, currency: 'BRL' })).toThrow();
    }
  });

  test('rejects an invalid currency', () => {
    expect(() => Money.from({ amount: '1.00', currency: 'brl' })).toThrow();
    expect(() => Money.from({ amount: '1.00', currency: 'REAL' })).toThrow();
  });

  test('accepts the PostgreSQL bigint limit and rejects one cent above it', () => {
    expect(Money.from({ amount: '92233720368547758.07', currency: 'BRL' }).toJSON().amount)
      .toBe('92233720368547758.07');
    expect(() => Money.from({ amount: '92233720368547758.08', currency: 'BRL' }))
      .toThrow();
  });

  test('adds and subtracts exact cents without mutating either operand', () => {
    const left = Money.from({ amount: '0.10', currency: 'BRL' });
    const right = Money.from({ amount: '0.03', currency: 'BRL' });

    expect(left.add(right).toJSON().amount).toBe('0.13');
    expect(left.subtract(right).toJSON().amount).toBe('0.07');
    expect(left.toJSON().amount).toBe('0.10');
    expect(right.toJSON().amount).toBe('0.03');
  });

  test('cannot be mutated after construction', () => {
    const money = Money.from({ amount: '1.00', currency: 'BRL' });

    expect(Object.isFrozen(money)).toBe(true);
  });

  test('represents zero and internal negative differences exactly', () => {
    const zero = Money.zero('BRL');
    const negative = zero.subtract(Money.from({ amount: '0.01', currency: 'BRL' }));

    expect(zero.isZero()).toBe(true);
    expect(negative.isNegative()).toBe(true);
    expect(negative.negate().isPositive()).toBe(true);
    expect(negative.toJSON().amount).toBe('-0.01');
    expect(negative.toString()).toBe('-0.01 BRL');
  });

  test('compares amounts of the same currency', () => {
    const small = Money.from({ amount: '1.00', currency: 'BRL' });
    const large = Money.from({ amount: '2.00', currency: 'BRL' });

    expect(small.isLessThan(large)).toBe(true);
    expect(large.isLessThan(small)).toBe(false);
    expect(small.equals(Money.from({ amount: '1.00', currency: 'BRL' }))).toBe(true);
  });

  test('rejects arithmetic and comparisons across currencies', () => {
    const brl = Money.from({ amount: '1.00', currency: 'BRL' });
    const usd = Money.from({ amount: '1.00', currency: 'USD' });

    expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.isLessThan(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.equals(usd)).toThrow(CurrencyMismatchError);
  });

  test('rejects arithmetic that exceeds the persisted range', () => {
    const maximum = Money.from({ amount: '92233720368547758.07', currency: 'BRL' });
    const cent = Money.from({ amount: '0.01', currency: 'BRL' });

    expect(() => maximum.add(cent)).toThrow(MoneyOverflowError);
  });

  test('rehydrates exact PostgreSQL bigint cents without floating point', () => {
    expect(Money.fromCents('10001', 'BRL').toJSON().amount).toBe('100.01');
    expect(Money.fromCents('-1', 'BRL').toJSON().amount).toBe('-0.01');
    expect(() => Money.fromCents('1.5', 'BRL')).toThrow();
    expect(() => Money.fromCents('9223372036854775808', 'BRL'))
      .toThrow(MoneyOverflowError);
  });
});
