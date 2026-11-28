import { describe, expect, test } from 'bun:test';
import { Money } from './money';
import {
  InvalidWagerTransactionError,
  InvalidWagerTransitionError,
  WagerCommand,
  WagerTransaction,
} from './wager-transaction';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const at = '2026-11-28T00:00:00.000Z';
const later = '2026-11-28T00:01:00.000Z';
const command: WagerCommand = {
  id: 'transaction-1',
  providerId: 'provider-1',
  externalTransactionId: 'external-1',
  idempotencyKey: 'key-1',
  payloadHash: 'hash-1',
  playerId: 'player-1',
  walletId: 'wallet-1',
  roundId: 'round-1',
  gameId: 'game-1',
  kind: 'BET',
  money: brl('80.00'),
  referenceExternalTransactionId: null,
  createdAt: at,
};

describe('WagerTransaction', () => {
  test('starts an external operation pending with immutable business fields', () => {
    const transaction = WagerTransaction.start(command);

    expect(transaction.status).toBe('PENDING');
    expect(transaction.state.kind).toBe('BET');
    expect(transaction.state.money.toJSON().amount).toBe('80.00');
    expect(transaction.state.resultBalance).toBeNull();
    expect(transaction.state.failureCode).toBeNull();
    expect(Object.isFrozen(transaction)).toBe(true);
    expect(Object.isFrozen(transaction.state)).toBe(true);
  });

  test('processes a bet with the balance snapshot from its completion', () => {
    const original = WagerTransaction.start(command);
    const done = original.process(brl('20.00'), later);

    expect(done.status).toBe('PROCESSED');
    expect(done.state.resultBalance?.toJSON().amount).toBe('20.00');
    expect(done.state.processedAt).toBe(later);
    expect(original.status).toBe('PENDING');
    expect(() => done.reject('INSUFFICIENT_FUNDS', brl('20.00'), later))
      .toThrow(InvalidWagerTransitionError);
    expect(() => done.process(brl('0.00'), later)).toThrow(InvalidWagerTransitionError);
  });

  test('rejects a bet with a stable code and balance snapshot', () => {
    const rejected = WagerTransaction.start(command)
      .reject('INSUFFICIENT_FUNDS', brl('100.00'), later);

    expect(rejected.status).toBe('REJECTED');
    expect(rejected.state.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(rejected.state.resultBalance?.toJSON().amount).toBe('100.00');
    expect(rejected.state.processedAt).toBe(later);
    expect(() => rejected.pendingReference(later, later)).toThrow(InvalidWagerTransitionError);
  });

  test('waits for an out-of-order reference and can be rescheduled or completed', () => {
    const refund = WagerTransaction.start({
      ...command,
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-1',
    });
    const pending = refund.pendingReference(later, '2026-11-29T00:00:00.000Z');
    const retried = pending.reschedule('2026-11-28T00:02:00.000Z');
    const processed = retried.process(brl('180.00'), later, 'referenced-bet-id');

    expect(pending.status).toBe('PENDING_REFERENCE');
    expect(pending.state.nextAttemptAt).toBe(later);
    expect(pending.state.expiresAt).toBe('2026-11-29T00:00:00.000Z');
    expect(retried.state.retryCount).toBe(1);
    expect(processed.status).toBe('PROCESSED');
    expect(processed.state.referenceTransactionId).toBe('referenced-bet-id');
    expect(processed.state.nextAttemptAt).toBeNull();
  });

  test('requires valid money and reference shape for each operation', () => {
    expect(() => WagerTransaction.start({ ...command, money: brl('0.00') }))
      .toThrow(InvalidWagerTransactionError);
    expect(() => WagerTransaction.start({ ...command, referenceExternalTransactionId: 'bet-1' }))
      .toThrow(InvalidWagerTransactionError);
    expect(() => WagerTransaction.start({ ...command, kind: 'REFUND' }))
      .toThrow(InvalidWagerTransactionError);
    expect(WagerTransaction.start({ ...command, kind: 'LOSS', money: brl('0.00') }).status)
      .toBe('PENDING');
  });

  test('requires resolved reference to complete a referenced operation', () => {
    const refund = WagerTransaction.start({
      ...command,
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-1',
    });
    expect(() => refund.process(brl('100.00'), later)).toThrow(InvalidWagerTransactionError);
    expect(() => WagerTransaction.start({
      ...command,
      kind: 'WIN',
      referenceExternalTransactionId: 'bet-1',
    }).process(brl('100.00'), later)).toThrow(InvalidWagerTransactionError);
  });

  test('rejects a resolved reference on an operation that has no reference', () => {
    expect(() => WagerTransaction.start(command)
      .process(brl('20.00'), later, 'unrelated-id'))
      .toThrow(InvalidWagerTransactionError);
  });

  test('rejects a completion snapshot in another currency', () => {
    const usd = Money.from({ amount: '20.00', currency: 'USD' });

    expect(() => WagerTransaction.start(command).process(usd, later))
      .toThrow(InvalidWagerTransactionError);
  });

  test('creates internal opening as processed and allows terminal failure', () => {
    const opening = WagerTransaction.opening({
      id: 'opening-1', playerId: 'player-1', walletId: 'wallet-1',
      money: brl('100.00'), at,
    });
    const failed = WagerTransaction.start(command).fail('PERMANENT_FAILURE', later);

    expect(opening.state.kind).toBe('OPENING');
    expect(opening.state.providerId).toBeNull();
    expect(opening.state.resultBalance?.toJSON().amount).toBe('100.00');
    expect(opening.status).toBe('PROCESSED');
    expect(failed.status).toBe('FAILED');
    expect(failed.state.failureCode).toBe('PERMANENT_FAILURE');
    expect(() => failed.process(brl('20.00'), later)).toThrow(InvalidWagerTransitionError);
  });

  test('rehydrates a persisted state without changing the terminal snapshot', () => {
    const state = WagerTransaction.start(command).process(brl('20.00'), later).state;
    const restored = WagerTransaction.rehydrate(state);

    expect(restored.state).toEqual(state);
    expect(restored.status).toBe('PROCESSED');
  });
});
