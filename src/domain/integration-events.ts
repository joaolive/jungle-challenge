import { MoneyProps } from './money';
import { WalletMovement } from './wallet';
import { WagerKind, WagerTransaction } from './wager-transaction';

export class InvalidIntegrationEventError extends Error {}

export interface EventMetadata {
  eventId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
}

export abstract class IntegrationEvent<TData extends object> {
  readonly eventType: string;
  readonly version = 1;
  readonly aggregateId: string;
  readonly data: TData;
  readonly eventId: string;
  readonly correlationId: string;
  readonly causationId: string | undefined;
  readonly occurredAt: string;

  protected constructor(metadata: EventMetadata, eventType: string, aggregateId: string, data: TData) {
    this.eventId = metadata.eventId;
    this.eventType = eventType;
    this.aggregateId = aggregateId;
    this.correlationId = metadata.correlationId;
    this.causationId = metadata.causationId;
    this.occurredAt = metadata.occurredAt;
    this.data = deepFreeze(data);
    Object.freeze(this);
  }

  toJSON(): object {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId === undefined ? {} : { causationId: this.causationId }),
      occurredAt: this.occurredAt,
      version: this.version,
      data: this.data,
    };
  }
}

interface TransactionData {
  transactionId: string;
  walletId: string;
  providerId: string | null;
  externalTransactionId: string | null;
  kind: WagerKind;
  money: MoneyProps;
  referenceTransactionId?: string;
}

interface ProcessedData extends TransactionData { balance: MoneyProps }
interface RejectedData extends TransactionData { failureCode: string; balance: MoneyProps }
interface PendingData extends TransactionData { referenceExternalTransactionId: string; expiresAt: string }
interface BalanceData {
  walletId: string;
  transactionId: string;
  direction: WalletMovement['direction'];
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

function transactionData(transaction: WagerTransaction): TransactionData {
  const state = transaction.state;
  return {
    transactionId: state.id,
    walletId: state.walletId,
    providerId: state.providerId,
    externalTransactionId: state.externalTransactionId,
    kind: state.kind,
    money: state.money.toJSON(),
    ...(state.referenceTransactionId === null
      ? {} : { referenceTransactionId: state.referenceTransactionId }),
  };
}

export class WagerTransactionProcessed extends IntegrationEvent<ProcessedData> {
  private constructor(metadata: EventMetadata, aggregateId: string, data: ProcessedData) {
    super(metadata, 'WagerTransactionProcessed', aggregateId, data);
  }

  static create(metadata: EventMetadata, transaction: WagerTransaction): WagerTransactionProcessed {
    const state = transaction.state;
    if (state.status !== 'PROCESSED' || state.resultBalance === null) {
      throw new InvalidIntegrationEventError('Transaction is not processed');
    }
    return new WagerTransactionProcessed(metadata, state.walletId, {
      ...transactionData(transaction), balance: state.resultBalance.toJSON(),
    });
  }
}

export class WagerTransactionRejected extends IntegrationEvent<RejectedData> {
  private constructor(metadata: EventMetadata, aggregateId: string, data: RejectedData) {
    super(metadata, 'WagerTransactionRejected', aggregateId, data);
  }

  static create(metadata: EventMetadata, transaction: WagerTransaction): WagerTransactionRejected {
    const state = transaction.state;
    if (state.status !== 'REJECTED' || state.failureCode === null || state.resultBalance === null) {
      throw new InvalidIntegrationEventError('Transaction is not rejected');
    }
    return new WagerTransactionRejected(metadata, state.walletId, {
      ...transactionData(transaction),
      failureCode: state.failureCode,
      balance: state.resultBalance.toJSON(),
    });
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<PendingData> {
  private constructor(metadata: EventMetadata, aggregateId: string, data: PendingData) {
    super(metadata, 'WagerTransactionPendingReference', aggregateId, data);
  }

  static create(metadata: EventMetadata, transaction: WagerTransaction): WagerTransactionPendingReference {
    const state = transaction.state;
    if (state.status !== 'PENDING_REFERENCE' || state.referenceExternalTransactionId === null
      || state.expiresAt === null) {
      throw new InvalidIntegrationEventError('Transaction is not pending a reference');
    }
    return new WagerTransactionPendingReference(metadata, state.walletId, {
      ...transactionData(transaction),
      referenceExternalTransactionId: state.referenceExternalTransactionId,
      expiresAt: state.expiresAt,
    });
  }
}

export class WalletBalanceChanged extends IntegrationEvent<BalanceData> {
  private constructor(metadata: EventMetadata, aggregateId: string, data: BalanceData) {
    super(metadata, 'WalletBalanceChanged', aggregateId, data);
  }

  static create(metadata: EventMetadata, walletId: string, transactionId: string, movement: WalletMovement): WalletBalanceChanged {
    return new WalletBalanceChanged(metadata, walletId, {
      walletId,
      transactionId,
      direction: movement.direction,
      money: movement.amount.toJSON(),
      balanceBefore: movement.balanceBefore.toJSON(),
      balanceAfter: movement.balanceAfter.toJSON(),
      walletVersion: movement.walletVersion,
    });
  }
}

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') deepFreeze(child);
  }
  return Object.freeze(value);
}
