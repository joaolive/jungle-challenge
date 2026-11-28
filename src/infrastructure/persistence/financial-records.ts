import { EntitySchema, Type } from '@mikro-orm/core';

export class ExactCentsType extends Type<string, string> {
  override convertToDatabaseValue(value: string): string { return value; }
  override convertToJSValue(value: string): string { return String(value); }
  override getColumnType(): string { return 'bigint'; }
}

export class WalletRecord {
  id!: string;
  playerId!: string;
  balanceCents!: string;
  currency!: string;
  version!: number;
  createdAt!: Date;
  updatedAt!: Date;
}

export const walletRecordSchema = new EntitySchema<WalletRecord>({
  class: WalletRecord,
  tableName: 'wallets',
  properties: {
    id: { type: 'uuid', primary: true },
    playerId: { type: 'uuid', fieldName: 'player_id' },
    currency: { type: 'string', columnType: 'char(3)' },
    balanceCents: { type: ExactCentsType, fieldName: 'balance_cents' },
    version: { type: 'number', columnType: 'integer' },
    createdAt: { type: Date, fieldName: 'created_at' },
    updatedAt: { type: Date, fieldName: 'updated_at' },
  },
});

export class WagerRecord {
  id!: string;
  providerId!: string | null;
  externalTransactionId!: string | null;
  idempotencyKey!: string | null;
  payloadHash!: string | null;
  playerId!: string;
  walletId!: string;
  roundId!: string | null;
  gameId!: string | null;
  kind!: string;
  amountCents!: string;
  currency!: string;
  referenceExternalTransactionId!: string | null;
  referenceTransactionId!: string | null;
  status!: string;
  failureCode!: string | null;
  resultBalanceCents!: string | null;
  processedAt!: Date | null;
  retryCount!: number;
  nextAttemptAt!: Date | null;
  expiresAt!: Date | null;
  createdAt!: Date;
}

export const wagerRecordSchema = new EntitySchema<WagerRecord>({
  class: WagerRecord,
  tableName: 'wager_transactions',
  properties: {
    id: { type: 'uuid', primary: true },
    providerId: { type: 'string', fieldName: 'provider_id', nullable: true },
    externalTransactionId: { type: 'string', fieldName: 'external_transaction_id', nullable: true },
    idempotencyKey: { type: 'string', fieldName: 'idempotency_key', nullable: true },
    payloadHash: { type: 'string', fieldName: 'payload_hash', nullable: true },
    playerId: { type: 'uuid', fieldName: 'player_id' },
    walletId: { type: 'uuid', fieldName: 'wallet_id' },
    roundId: { type: 'string', fieldName: 'round_id', nullable: true },
    gameId: { type: 'string', fieldName: 'game_id', nullable: true },
    kind: { type: 'string' },
    amountCents: { type: ExactCentsType, fieldName: 'amount_cents' },
    currency: { type: 'string', columnType: 'char(3)' },
    referenceExternalTransactionId: {
      type: 'string', fieldName: 'reference_external_transaction_id', nullable: true,
    },
    referenceTransactionId: { type: 'uuid', fieldName: 'reference_transaction_id', nullable: true },
    status: { type: 'string' },
    failureCode: { type: 'string', fieldName: 'failure_code', nullable: true },
    resultBalanceCents: { type: ExactCentsType, fieldName: 'result_balance_cents', nullable: true },
    processedAt: { type: Date, fieldName: 'processed_at', nullable: true },
    retryCount: { type: 'number', fieldName: 'retry_count' },
    nextAttemptAt: { type: Date, fieldName: 'next_attempt_at', nullable: true },
    expiresAt: { type: Date, fieldName: 'expires_at', nullable: true },
    createdAt: { type: Date, fieldName: 'created_at' },
  },
});

export class LedgerRecord {
  id!: string;
  walletId!: string;
  transactionId!: string;
  walletVersion!: number;
  currency!: string;
  direction!: 'CREDIT' | 'DEBIT';
  amountCents!: string;
  balanceBeforeCents!: string;
  balanceAfterCents!: string;
  createdAt!: Date;
}

export const ledgerRecordSchema = new EntitySchema<LedgerRecord>({
  class: LedgerRecord,
  tableName: 'wallet_ledger_entries',
  properties: {
    id: { type: 'uuid', primary: true },
    walletId: { type: 'uuid', fieldName: 'wallet_id' },
    transactionId: { type: 'uuid', fieldName: 'transaction_id' },
    walletVersion: { type: 'number', fieldName: 'wallet_version' },
    currency: { type: 'string', columnType: 'char(3)' },
    direction: { type: 'string' },
    amountCents: { type: ExactCentsType, fieldName: 'amount_cents' },
    balanceBeforeCents: { type: ExactCentsType, fieldName: 'balance_before_cents' },
    balanceAfterCents: { type: ExactCentsType, fieldName: 'balance_after_cents' },
    createdAt: { type: Date, fieldName: 'created_at' },
  },
});

export class InboxRecord {
  consumerName!: string;
  messageId!: string;
  payloadHash!: string;
  receivedAt!: Date;
  processedAt!: Date;
}

export const inboxRecordSchema = new EntitySchema<InboxRecord>({
  class: InboxRecord,
  tableName: 'inbox_messages',
  properties: {
    consumerName: { type: 'string', fieldName: 'consumer_name', primary: true },
    messageId: { type: 'string', fieldName: 'message_id', primary: true },
    payloadHash: { type: 'string', fieldName: 'payload_hash' },
    receivedAt: { type: Date, fieldName: 'received_at' },
    processedAt: { type: Date, fieldName: 'processed_at' },
  },
});

export class OutboxRecord {
  id!: string;
  aggregateId!: string;
  eventType!: string;
  payload!: Record<string, unknown>;
  occurredAt!: Date;
  attempts!: number;
  nextAttemptAt!: Date;
  publishedAt!: Date | null;
  claimToken!: string | null;
  claimedUntil!: Date | null;
  position!: string;
}

export const outboxRecordSchema = new EntitySchema<OutboxRecord>({
  class: OutboxRecord,
  tableName: 'outbox_messages',
  properties: {
    id: { type: 'uuid', primary: true },
    aggregateId: { type: 'uuid', fieldName: 'aggregate_id' },
    eventType: { type: 'string', fieldName: 'event_type' },
    payload: { type: 'json', columnType: 'jsonb' },
    occurredAt: { type: Date, fieldName: 'occurred_at' },
    attempts: { type: 'number' },
    nextAttemptAt: { type: Date, fieldName: 'next_attempt_at' },
    publishedAt: { type: Date, fieldName: 'published_at', nullable: true },
    claimToken: { type: 'uuid', fieldName: 'claim_token', nullable: true },
    claimedUntil: { type: Date, fieldName: 'claimed_until', nullable: true },
    position: { type: 'string', columnType: 'bigint' },
  },
});
