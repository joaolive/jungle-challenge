import { describe, expect, test } from 'bun:test';
import { Money } from './money';
import { settleWager } from './settle-wager';
import { Wallet } from './wallet';
import { WagerCommand, WagerKind, WagerTransaction } from './wager-transaction';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const at = '2026-11-28T00:00:00.000Z';
const later = '2026-11-28T00:00:05.000Z';
const expiry = '2026-11-29T00:00:00.000Z';
const wallet = (amount = '100.00'): Wallet => Wallet.open({
  id: 'wallet-1', playerId: 'player-1', balance: brl(amount), createdAt: at,
});
const tx = (kind: WagerKind, amount: string, referenceExternalTransactionId: string | null = null): WagerTransaction => {
  const command: WagerCommand = {
    id: `${kind.toLowerCase()}-1`,
    providerId: 'provider-1',
    externalTransactionId: `${kind.toLowerCase()}-external`,
    idempotencyKey: `${kind.toLowerCase()}-key`,
    payloadHash: `${kind.toLowerCase()}-hash`,
    playerId: 'player-1', walletId: 'wallet-1', roundId: 'round-1', gameId: 'game-1',
    kind: kind as WagerCommand['kind'], money: brl(amount), referenceExternalTransactionId,
    createdAt: at,
  };
  return WagerTransaction.start(command);
};
const referenceBet = (): WagerTransaction => tx('BET', '80.00').process(brl('20.00'), at);
const settle = (transaction: WagerTransaction, options: {
  wallet?: Wallet; reference?: WagerTransaction | null; directReversalExists?: boolean;
  at?: string;
} = {}) => settleWager({
  wallet: options.wallet ?? wallet(), transaction,
  reference: options.reference, directReversalExists: options.directReversalExists,
  at: options.at ?? later, nextAttemptAt: later, expiresAt: expiry,
});

describe('settleWager', () => {
  test('BET debits one movement and rejects a second unaffordable bet', () => {
    const first = settle(tx('BET', '80.00'));
    const second = settle(tx('BET', '80.00'), { wallet: first.wallet });

    expect(first.transaction.status).toBe('PROCESSED');
    expect(first.movement?.direction).toBe('DEBIT');
    expect(first.wallet.balance.toJSON().amount).toBe('20.00');
    expect(second.transaction.status).toBe('REJECTED');
    expect(second.transaction.state.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(second.wallet.balance.toJSON().amount).toBe('20.00');
    expect(second.movement).toBeNull();
  });

  test('WIN credits its own amount even when it differs from a referenced BET', () => {
    const result = settle(tx('WIN', '25.00', 'bet-external'), { reference: referenceBet() });

    expect(result.transaction.status).toBe('PROCESSED');
    expect(result.transaction.state.referenceTransactionId).toBe('bet-1');
    expect(result.movement?.direction).toBe('CREDIT');
    expect(result.wallet.balance.toJSON().amount).toBe('125.00');
  });

  test('LOSS is processed without changing balance or wallet version', () => {
    const original = wallet();
    const result = settle(tx('LOSS', '0.00'), { wallet: original });

    expect(result.transaction.status).toBe('PROCESSED');
    expect(result.transaction.state.resultBalance?.toJSON().amount).toBe('100.00');
    expect(result.wallet).toBe(original);
    expect(result.wallet.version).toBe(1);
    expect(result.movement).toBeNull();
  });

  test('REFUND credits the exact processed BET amount', () => {
    const result = settle(tx('REFUND', '80.00', 'bet-external'), {
      wallet: wallet('20.00'), reference: referenceBet(),
    });

    expect(result.transaction.status).toBe('PROCESSED');
    expect(result.wallet.balance.toJSON().amount).toBe('100.00');
    expect(result.movement?.direction).toBe('CREDIT');
  });

  test('ROLLBACK reverses a BET with a credit and a WIN with a debit', () => {
    const betUndo = settle(tx('ROLLBACK', '80.00', 'bet-external'), {
      wallet: wallet('20.00'), reference: referenceBet(),
    });
    const win = tx('WIN', '30.00').process(brl('130.00'), at);
    const winUndo = settle(tx('ROLLBACK', '30.00', 'win-external'), {
      wallet: wallet('100.00'), reference: win,
    });

    expect(betUndo.wallet.balance.toJSON().amount).toBe('100.00');
    expect(betUndo.movement?.direction).toBe('CREDIT');
    expect(winUndo.wallet.balance.toJSON().amount).toBe('70.00');
    expect(winUndo.movement?.direction).toBe('DEBIT');
  });

  test('ROLLBACK of a credit rejects if its inverse debit has insufficient funds', () => {
    const win = tx('WIN', '30.00').process(brl('130.00'), at);
    const result = settle(tx('ROLLBACK', '30.00', 'win-external'), {
      wallet: wallet('20.00'), reference: win,
    });

    expect(result.transaction.status).toBe('REJECTED');
    expect(result.transaction.state.failureCode).toBe('REVERSAL_INSUFFICIENT_FUNDS');
    expect(result.movement).toBeNull();
  });

  test('a missing reference remains pending for later retry', () => {
    const result = settle(tx('REFUND', '80.00', 'bet-external'));

    expect(result.transaction.status).toBe('PENDING_REFERENCE');
    expect(result.transaction.state.nextAttemptAt).toBe(later);
    expect(result.wallet.balance.toJSON().amount).toBe('100.00');
    expect(result.movement).toBeNull();
  });

  test('an expired pending refund cannot settle when its reference arrives late', () => {
    const pending = settle(tx('REFUND', '80.00', 'bet-external')).transaction;
    const lateReference = tx('BET', '80.00').process(brl('20.00'), expiry);
    const result = settle(pending, { reference: lateReference, at: expiry });

    expect(result.transaction.status).toBe('REJECTED');
    expect(result.transaction.state.failureCode).toBe('REFERENCE_TIMEOUT');
    expect(result.movement).toBeNull();
    expect(result.wallet.balance.toJSON().amount).toBe('100.00');
  });

  test('settles a reference processed before expiry when the worker wakes after expiry', () => {
    const pending = settle(tx('REFUND', '80.00', 'bet-external')).transaction;
    const result = settle(pending, {
      wallet: wallet('20.00'), reference: referenceBet(),
      at: '2026-11-29T01:00:00.000Z',
    });

    expect(result.transaction.status).toBe('PROCESSED');
    expect(result.wallet.balance.toJSON().amount).toBe('100.00');
  });

  test('keeps a failed reference rejected when the worker wakes after expiry', () => {
    const pending = settle(tx('REFUND', '80.00', 'bet-external')).transaction;
    const rejectedReference = tx('BET', '80.00').reject('INSUFFICIENT_FUNDS', brl('20.00'), at);
    const result = settle(pending, {
      wallet: wallet('20.00'), reference: rejectedReference,
      at: '2026-11-29T01:00:00.000Z',
    });

    expect(result.transaction.status).toBe('REJECTED');
    expect(result.transaction.state.failureCode).toBe('REFERENCE_NOT_PROCESSED');
  });

  test('rejects mismatched reference amount and a second direct reversal', () => {
    const mismatch = settle(tx('REFUND', '79.00', 'bet-external'), { reference: referenceBet() });
    const repeated = settle(tx('REFUND', '80.00', 'bet-external'), {
      reference: referenceBet(), directReversalExists: true,
    });

    expect(mismatch.transaction.state.failureCode).toBe('REFERENCE_AMOUNT_MISMATCH');
    expect(repeated.transaction.state.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    expect(mismatch.movement).toBeNull();
    expect(repeated.movement).toBeNull();
  });

  test('rejects self-reference immediately instead of leaving it pending', () => {
    const result = settle(tx('REFUND', '80.00', 'refund-external'));
    expect(result.transaction.status).toBe('REJECTED');
    expect(result.transaction.state.failureCode).toBe('REFERENCE_SELF');
    expect(result.movement).toBeNull();
  });

  test('uses the contracted failure codes for player, context and reference kind', () => {
    const foreignPlayer = Wallet.open({
      id: 'wallet-1', playerId: 'other-player', balance: brl('100.00'), createdAt: at,
    });
    const wrongContext = WagerTransaction.rehydrate({
      ...referenceBet().state, roundId: 'other-round',
    });
    const wrongKind = tx('WIN', '80.00').process(brl('180.00'), at);

    expect(settle(tx('BET', '1.00'), { wallet: foreignPlayer })
      .transaction.state.failureCode).toBe('PLAYER_WALLET_MISMATCH');
    expect(settle(tx('REFUND', '80.00', 'bet-external'), { reference: wrongContext })
      .transaction.state.failureCode).toBe('REFERENCE_CONTEXT_MISMATCH');
    expect(settle(tx('REFUND', '80.00', 'win-external'), { reference: wrongKind })
      .transaction.state.failureCode).toBe('REFERENCE_KIND_INVALID');
  });

  test('rejects a different currency with a snapshot in the wallet currency', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    const foreignCurrency = WagerTransaction.rehydrate({
      ...tx('BET', '1.00').state, money: usd,
    });
    const result = settle(foreignCurrency);

    expect(result.transaction.status).toBe('REJECTED');
    expect(result.transaction.state.failureCode).toBe('CURRENCY_MISMATCH');
    expect(result.transaction.state.resultBalance?.toJSON()).toEqual({
      amount: '100.00', currency: 'BRL',
    });
    expect(result.movement).toBeNull();
  });
});
