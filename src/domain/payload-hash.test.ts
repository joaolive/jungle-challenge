import { describe, expect, test } from 'bun:test';
import { hashInboxPayload, hashWagerPayload, WagerPayload } from './payload-hash';

const payload: WagerPayload = {
  providerId: 'provider-1',
  externalTransactionId: 'external-1',
  playerId: 'player-1',
  walletId: 'wallet-1',
  roundId: 'round-1',
  gameId: 'game-1',
  kind: 'BET',
  money: { amount: '80.00', currency: 'BRL' },
};

describe('hashWagerPayload', () => {
  test('uses the fixed canonical SHA-256 digest of business fields', () => {
    expect(hashWagerPayload(payload))
      .toBe('2dd72a17f54d205e892eb5e21b2d1e436c358275706e044955c883c6e6800652');
  });

  test('ignores transport metadata and insertion order', () => {
    const reordered = {
      money: { currency: 'BRL', amount: '80.00' },
      kind: 'BET', gameId: 'game-1', roundId: 'round-1', walletId: 'wallet-1',
      playerId: 'player-1', externalTransactionId: 'external-1', providerId: 'provider-1',
      idempotencyKey: 'different-header', messageId: 'different-message',
    } as WagerPayload;

    expect(hashWagerPayload(reordered)).toBe(hashWagerPayload(payload));
  });

  test('changes when the amount or reference changes', () => {
    expect(hashWagerPayload({ ...payload, money: { amount: '80.01', currency: 'BRL' } }))
      .not.toBe(hashWagerPayload(payload));
    expect(hashWagerPayload({ ...payload, referenceExternalTransactionId: 'bet-1' }))
      .not.toBe(hashWagerPayload(payload));
  });

  test('omits an absent optional reference', () => {
    expect(hashWagerPayload({ ...payload, referenceExternalTransactionId: null }))
      .toBe(hashWagerPayload(payload));
  });
});

test('inbox hash uses the canonical message ID, type and data envelope', () => {
  expect(hashInboxPayload('message-1', payload, 'key-1'))
    .toBe('9550340a7210c49d83b911a5dd1ac29d64de5c46c7056d5f0531af08fb01772b');
  expect(hashInboxPayload('message-2', payload, 'key-1'))
    .not.toBe(hashInboxPayload('message-1', payload, 'key-1'));
});
