import { MoneyOverflowError } from './money';
import { InsufficientFundsError, Wallet, WalletMovement } from './wallet';
import { WagerTransaction } from './wager-transaction';

export interface SettleWagerInput {
  wallet: Wallet;
  transaction: WagerTransaction;
  reference?: WagerTransaction | null | undefined;
  directReversalExists?: boolean | undefined;
  at: string;
  nextAttemptAt: string;
  expiresAt: string;
}

export interface SettleWagerResult {
  wallet: Wallet;
  transaction: WagerTransaction;
  movement: WalletMovement | null;
}

export function settleWager(input: SettleWagerInput): SettleWagerResult {
  const { wallet, transaction, at } = input;
  const current = transaction.state;
  const rejected = (code: string): SettleWagerResult => ({
    wallet,
    transaction: transaction.reject(code, wallet.balance, at),
    movement: null,
  });

  if (wallet.id !== current.walletId) return rejected('WALLET_MISMATCH');
  if (wallet.playerId !== current.playerId) return rejected('PLAYER_WALLET_MISMATCH');
  if (wallet.balance.currency !== current.money.currency) return rejected('CURRENCY_MISMATCH');

  const referenceId = current.referenceExternalTransactionId;
  const reference = input.reference ?? null;
  if (referenceId !== null) {
    if (referenceId === current.externalTransactionId) return rejected('REFERENCE_SELF');
    if (current.status === 'PENDING_REFERENCE' && current.expiresAt !== null
      && at >= current.expiresAt) {
      if (reference === null) return rejected('REFERENCE_NOT_FOUND');
      if (reference.status === 'PENDING' || reference.status === 'PENDING_REFERENCE'
        || reference.status === 'PROCESSED'
          && (reference.state.processedAt === null
            || reference.state.processedAt >= current.expiresAt)) {
        return rejected('REFERENCE_TIMEOUT');
      }
    }
    if (reference === null || reference.status === 'PENDING'
      || reference.status === 'PENDING_REFERENCE') {
      const deadline = current.expiresAt ?? input.expiresAt;
      if (at >= deadline) {
        return rejected(reference === null ? 'REFERENCE_NOT_FOUND' : 'REFERENCE_TIMEOUT');
      }
      return {
        wallet,
        transaction: transaction.status === 'PENDING_REFERENCE'
          ? transaction.reschedule(input.nextAttemptAt)
          : transaction.pendingReference(input.nextAttemptAt, deadline),
        movement: null,
      };
    }
    if (reference.status !== 'PROCESSED') return rejected('REFERENCE_NOT_PROCESSED');
    const referenced = reference.state;
    if (referenced.externalTransactionId !== referenceId
      || referenced.providerId !== current.providerId
      || referenced.walletId !== current.walletId
      || referenced.playerId !== current.playerId
      || referenced.roundId !== current.roundId
      || referenced.money.currency !== current.money.currency) {
      return rejected('REFERENCE_CONTEXT_MISMATCH');
    }
    const validKind = current.kind === 'WIN' || current.kind === 'REFUND'
      ? referenced.kind === 'BET'
      : current.kind === 'ROLLBACK'
        && (referenced.kind === 'BET' || referenced.kind === 'WIN' || referenced.kind === 'REFUND');
    if (!validKind) return rejected('REFERENCE_KIND_INVALID');
    if ((current.kind === 'REFUND' || current.kind === 'ROLLBACK')
      && !current.money.equals(referenced.money)) {
      return rejected('REFERENCE_AMOUNT_MISMATCH');
    }
    if ((current.kind === 'REFUND' || current.kind === 'ROLLBACK')
      && input.directReversalExists) {
      return rejected('REFERENCE_ALREADY_REVERSED');
    }
  }

  if (current.kind === 'LOSS') {
    return { wallet, transaction: transaction.process(wallet.balance, at), movement: null };
  }

  try {
    const debit = current.kind === 'BET'
      || (current.kind === 'ROLLBACK' && reference?.state.kind !== 'BET');
    const result = debit
      ? wallet.debit(current.money, at)
      : wallet.credit(current.money, at);
    return {
      wallet: result.wallet,
      transaction: transaction.process(result.wallet.balance, at, reference?.state.id),
      movement: result.movement,
    };
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      return rejected(current.kind === 'ROLLBACK'
        ? 'REVERSAL_INSUFFICIENT_FUNDS' : 'INSUFFICIENT_FUNDS');
    }
    if (error instanceof MoneyOverflowError) return rejected('BALANCE_LIMIT_EXCEEDED');
    throw error;
  }
}
