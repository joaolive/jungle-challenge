import { describe, expect, test } from 'bun:test';
import { Money } from './money';
import {
  InvalidIntegrationEventError,
  WalletBalanceChanged,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from './integration-events';
import { Wallet } from './wallet';
import { WagerCommand, WagerTransaction } from './wager-transaction';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const at = '2026-11-28T00:00:00.000Z';
const metadata = { eventId: 'event-1', correlationId: 'correlation-1', occurredAt: at };
const command: WagerCommand = {
  id: 'transaction-1', providerId: 'provider-1', externalTransactionId: 'external-1',
  idempotencyKey: 'key-1', payloadHash: 'hash-1', playerId: 'player-1', walletId: 'wallet-1',
  roundId: 'round-1', gameId: 'game-1', kind: 'BET', money: brl('80.00'),
  referenceExternalTransactionId: null, createdAt: at,
};

describe('integration events', () => {
  test('serializes a processed transaction with fixed type, version, and decimal money', () => {
    const transaction = WagerTransaction.start(command).process(brl('20.00'), at);
    const event = WagerTransactionProcessed.create(metadata, transaction);
    const envelope = event.toJSON();

    expect(envelope).toEqual({
      eventId: 'event-1', eventType: 'WagerTransactionProcessed', aggregateId: 'wallet-1',
      correlationId: 'correlation-1', occurredAt: at, version: 1,
      data: {
        transactionId: 'transaction-1', walletId: 'wallet-1', providerId: 'provider-1',
        externalTransactionId: 'external-1', kind: 'BET',
        money: { amount: '80.00', currency: 'BRL' },
        balance: { amount: '20.00', currency: 'BRL' },
      },
    });
    expect(JSON.stringify(event)).toContain('"80.00"');
    expect(Object.isFrozen(event)).toBe(true);
  });

  test('serializes rejection with its stable failure code', () => {
    const transaction = WagerTransaction.start(command)
      .reject('INSUFFICIENT_FUNDS', brl('20.00'), at);
    const event = WagerTransactionRejected.create(metadata, transaction);

    expect(event.toJSON()).toMatchObject({
      eventType: 'WagerTransactionRejected', version: 1,
      data: { transactionId: 'transaction-1', failureCode: 'INSUFFICIENT_FUNDS' },
    });
  });

  test('serializes a pending reference with expiry and optional causation', () => {
    const transaction = WagerTransaction.start({
      ...command, kind: 'REFUND', referenceExternalTransactionId: 'bet-1',
    }).pendingReference(at, '2026-11-29T00:00:00.000Z');
    const event = WagerTransactionPendingReference.create({
      ...metadata, causationId: 'message-1',
    }, transaction);

    expect(event.toJSON()).toMatchObject({
      eventType: 'WagerTransactionPendingReference', causationId: 'message-1',
      data: { referenceExternalTransactionId: 'bet-1', expiresAt: '2026-11-29T00:00:00.000Z' },
    });
  });

  test('serializes wallet movement and immutable version', () => {
    const movement = Wallet.open({
      id: 'wallet-1', playerId: 'player-1', balance: brl('100.00'), createdAt: at,
    }).debit(brl('80.00'), at).movement;
    const event = WalletBalanceChanged.create(metadata, 'wallet-1', 'transaction-1', movement);

    expect(event.toJSON()).toMatchObject({
      eventType: 'WalletBalanceChanged', aggregateId: 'wallet-1',
      data: {
        direction: 'DEBIT', money: { amount: '80.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '20.00', currency: 'BRL' }, walletVersion: 2,
      },
    });
  });

  test('rejects events built from the wrong transaction status', () => {
    expect(() => WagerTransactionProcessed.create(metadata, WagerTransaction.start(command)))
      .toThrow(InvalidIntegrationEventError);
    expect(() => WagerTransactionRejected.create(metadata, WagerTransaction.start(command)))
      .toThrow(InvalidIntegrationEventError);
  });
});
