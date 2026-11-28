import { Money } from './money';

export type WagerKind = 'OPENING' | 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';
export type WagerStatus = 'PENDING' | 'PENDING_REFERENCE' | 'PROCESSED' | 'REJECTED' | 'FAILED';
export class InvalidWagerTransactionError extends Error {}
export class InvalidWagerTransitionError extends Error {}

export interface WagerCommand {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: Exclude<WagerKind, 'OPENING'>;
  money: Money;
  referenceExternalTransactionId: string | null;
  createdAt: string;
}

export interface WagerTransactionState extends Omit<WagerCommand,
  'kind' | 'providerId' | 'externalTransactionId' | 'idempotencyKey' | 'payloadHash' | 'roundId' | 'gameId'> {
  providerId: string | null;
  externalTransactionId: string | null;
  idempotencyKey: string | null;
  payloadHash: string | null;
  roundId: string | null;
  gameId: string | null;
  kind: WagerKind;
  status: WagerStatus;
  referenceTransactionId: string | null;
  failureCode: string | null;
  resultBalance: Money | null;
  processedAt: string | null;
  retryCount: number;
  nextAttemptAt: string | null;
  expiresAt: string | null;
}

export class WagerTransaction {
  private constructor(private readonly data: WagerTransactionState) {
    Object.freeze(data);
    Object.freeze(this);
  }

  static start(command: WagerCommand): WagerTransaction {
    const needsPositive = command.kind !== 'LOSS';
    if (command.money.isNegative() || (needsPositive && !command.money.isPositive())) {
      throw new InvalidWagerTransactionError('Invalid operation amount');
    }
    const hasReference = command.referenceExternalTransactionId !== null;
    if ((command.kind === 'BET' || command.kind === 'LOSS') && hasReference
      || (command.kind === 'REFUND' || command.kind === 'ROLLBACK') && !hasReference) {
      throw new InvalidWagerTransactionError('Invalid reference for operation');
    }
    return new WagerTransaction({
      ...command,
      status: 'PENDING',
      referenceTransactionId: null,
      failureCode: null,
      resultBalance: null,
      processedAt: null,
      retryCount: 0,
      nextAttemptAt: null,
      expiresAt: null,
    });
  }

  static opening(props: { id: string; playerId: string; walletId: string; money: Money; at: string }): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError('Opening amount must be positive');
    }
    return new WagerTransaction({
      id: props.id,
      playerId: props.playerId,
      walletId: props.walletId,
      money: props.money,
      createdAt: props.at,
      providerId: null,
      externalTransactionId: null,
      idempotencyKey: null,
      payloadHash: null,
      roundId: null,
      gameId: null,
      kind: 'OPENING',
      referenceExternalTransactionId: null,
      referenceTransactionId: null,
      status: 'PROCESSED',
      failureCode: null,
      resultBalance: props.money,
      processedAt: props.at,
      retryCount: 0,
      nextAttemptAt: null,
      expiresAt: null,
    });
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction({ ...state });
  }

  get state(): WagerTransactionState { return this.data; }
  get status(): WagerStatus { return this.data.status; }

  pendingReference(nextAttemptAt: string, expiresAt: string): WagerTransaction {
    if (this.status !== 'PENDING') {
      throw new InvalidWagerTransitionError('Only a new transaction can wait for a reference');
    }
    if (this.data.referenceExternalTransactionId === null) {
      throw new InvalidWagerTransactionError('Reference is required');
    }
    return this.with({ status: 'PENDING_REFERENCE', nextAttemptAt, expiresAt });
  }

  reschedule(nextAttemptAt: string): WagerTransaction {
    if (this.status !== 'PENDING_REFERENCE') {
      throw new InvalidWagerTransitionError('Transaction is not waiting for a reference');
    }
    return this.with({ retryCount: this.data.retryCount + 1, nextAttemptAt });
  }

  process(balance: Money, at: string, referenceTransactionId?: string): WagerTransaction {
    this.assertPending();
    this.assertBalanceCurrency(balance);
    if (this.data.referenceExternalTransactionId !== null && !referenceTransactionId) {
      throw new InvalidWagerTransactionError('Resolved reference is required');
    }
    if (this.data.referenceExternalTransactionId === null && referenceTransactionId) {
      throw new InvalidWagerTransactionError('Unexpected resolved reference');
    }
    return this.with({
      status: 'PROCESSED',
      resultBalance: balance,
      referenceTransactionId: referenceTransactionId ?? null,
      processedAt: at,
      nextAttemptAt: null,
    });
  }

  reject(code: string, balance: Money, at: string): WagerTransaction {
    this.assertPending();
    if (balance.isNegative()) {
      throw new InvalidWagerTransactionError('Invalid result balance');
    }
    if (!code) {
      throw new InvalidWagerTransactionError('Failure code is required');
    }
    return this.with({
      status: 'REJECTED',
      failureCode: code,
      resultBalance: balance,
      processedAt: at,
      nextAttemptAt: null,
    });
  }

  fail(code: string, at: string): WagerTransaction {
    this.assertPending();
    if (!code) {
      throw new InvalidWagerTransactionError('Failure code is required');
    }
    return this.with({ status: 'FAILED', failureCode: code, processedAt: at, nextAttemptAt: null });
  }

  private assertPending(): void {
    if (this.status !== 'PENDING' && this.status !== 'PENDING_REFERENCE') {
      throw new InvalidWagerTransitionError('Transaction is already terminal');
    }
  }

  private assertBalanceCurrency(balance: Money): void {
    if (balance.currency !== this.data.money.currency || balance.isNegative()) {
      throw new InvalidWagerTransactionError('Invalid result balance');
    }
  }

  private with(change: Partial<WagerTransactionState>): WagerTransaction {
    return new WagerTransaction({ ...this.data, ...change });
  }
}
