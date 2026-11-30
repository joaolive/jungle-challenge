import { Inject, Injectable, Optional } from '@nestjs/common';
import { EntityManager, MikroORM, UniqueConstraintViolationException } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { Money, MoneyProps } from '../domain/money';
import { hashInboxPayload, hashLegacyInboxPayload, hashWagerPayload,
  WagerPayload } from '../domain/payload-hash';
import { settleWager } from '../domain/settle-wager';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WagerTransaction, WagerStatus } from '../domain/wager-transaction';
import { WalletBalanceChanged, WagerTransactionPendingReference,
  WagerTransactionProcessed, WagerTransactionRejected } from '../domain/integration-events';
import { WalletNotFoundError } from './get-wallet';
import { isRetryableTransactionError } from './database-errors';
import { FinancialRepository } from './financial-repository';
import { TransactionMetrics } from './transaction-metrics';

export class IdempotencyConflictError extends Error {}
export class ExternalTransactionConflictError extends Error {}
export class InboxMessageConflictError extends Error {}

export interface ProcessWagerInput {
  payload: WagerPayload;
  idempotencyKey: string;
  correlationId: string;
  delivery?: { consumerName: string; messageId: string };
}

export interface ProcessWagerResult {
  transactionId: string;
  status: WagerStatus;
  failureCode?: string;
  balance?: MoneyProps;
  idempotentReplay: boolean;
}

function result(transaction: WagerTransaction, idempotentReplay: boolean): ProcessWagerResult {
  const state = transaction.state;
  return {
    transactionId: state.id,
    status: state.status,
    ...(state.failureCode === null ? {} : { failureCode: state.failureCode }),
    ...(state.resultBalance === null ? {} : { balance: state.resultBalance.toJSON() }),
    idempotentReplay,
  };
}

@Injectable()
export class ProcessWager {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
    @Optional() @Inject(TransactionMetrics) private readonly metrics?: TransactionMetrics,
  ) {}

  async execute(input: ProcessWagerInput, retryAttempt = 0): Promise<ProcessWagerResult> {
    const hash = hashWagerPayload(input.payload);
    const preexisting = input.delivery ? null
      : await this.findExisting(this.orm.em.fork(), input, hash);
    if (preexisting) return preexisting;

    try {
      return await this.orm.em.fork().transactional(async (em) => {
        if (input.delivery) await this.recordInbox(em, input);
        const wallet = await this.repository.wallet(em, input.payload.walletId, true);
        if (!wallet) throw new WalletNotFoundError('Wallet not found');
        const existing = await this.findExisting(em, input, hash);
        if (existing) return existing;

        const now = new Date();
        const at = now.toISOString();
        const money = Money.from(input.payload.money);
        const transaction = WagerTransaction.start({
          id: randomUUID(), providerId: input.payload.providerId,
          externalTransactionId: input.payload.externalTransactionId,
          idempotencyKey: input.idempotencyKey, payloadHash: hash,
          playerId: input.payload.playerId, walletId: input.payload.walletId,
          roundId: input.payload.roundId, gameId: input.payload.gameId,
          kind: input.payload.kind, money,
          referenceExternalTransactionId: input.payload.referenceExternalTransactionId ?? null,
          createdAt: at,
        });
        const referenceExternalId = transaction.state.referenceExternalTransactionId;
        const reference = referenceExternalId === null ? null
          : await this.repository.wagerByExternal(em, input.payload.providerId, referenceExternalId);
        const directReversalExists = reference === null ? false
          : await this.repository.hasProcessedReversal(em, reference.state.id);
        const settled = settleWager({
          wallet, transaction, reference,
          directReversalExists,
          at,
          nextAttemptAt: new Date(now.getTime() + 5_000).toISOString(),
          expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
        });
        const state = settled.transaction.state;
        await this.repository.insertWager(em, settled.transaction);

        if (settled.movement !== null) {
          const movement = settled.movement;
          const ledger = WalletLedgerEntry.create({
            id: randomUUID(), walletId: wallet.id,
            transactionId: state.id, ...movement, createdAt: at,
          });
          await this.repository.updateWallet(em, settled.wallet);
          await this.repository.insertLedger(em, ledger);
        }

        const metadata = { correlationId: input.correlationId, occurredAt: at };
        const event = state.status === 'PROCESSED'
          ? WagerTransactionProcessed.create({ ...metadata, eventId: randomUUID() }, settled.transaction)
          : state.status === 'REJECTED'
            ? WagerTransactionRejected.create({ ...metadata, eventId: randomUUID() }, settled.transaction)
            : WagerTransactionPendingReference.create({ ...metadata, eventId: randomUUID() }, settled.transaction);
        const events = settled.movement === null ? [event] : [event,
          WalletBalanceChanged.create({ ...metadata, eventId: randomUUID() },
            wallet.id, state.id, settled.movement)];
        for (const integrationEvent of events) {
          await this.repository.insertOutbox(em, integrationEvent);
        }
        return result(settled.transaction, false);
      });
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException
        || (typeof error === 'object' && error !== null && 'code' in error
          && error.code === '23505')) {
        const existing = await this.findExisting(this.orm.em.fork(), input, hash);
        if (existing) {
          if (input.delivery) {
            await this.orm.em.fork().transactional((em) => this.recordInbox(em, input));
          }
          return existing;
        }
      }
      if (isRetryableTransactionError(error) && retryAttempt < 2) {
        this.metrics?.lockConflict(error);
        const jitterMs = 10 + Math.floor(Math.random() * 20) * (retryAttempt + 1);
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
        return this.execute(input, retryAttempt + 1);
      }
      throw error;
    }
  }

  private async recordInbox(em: EntityManager, input: ProcessWagerInput): Promise<void> {
    const delivery = input.delivery;
    if (!delivery) return;
    const hash = hashInboxPayload(delivery.messageId, input.payload, input.idempotencyKey);
    const existingHash = await this.repository.insertOrGetInboxHash(
      em, delivery.consumerName, delivery.messageId, hash);
    if (existingHash !== hash
      && existingHash !== hashLegacyInboxPayload(input.payload, input.idempotencyKey)) {
      throw new InboxMessageConflictError('SQS message ID has a different payload');
    }
  }

  private async findExisting(
    em: EntityManager, input: ProcessWagerInput, hash: string,
  ): Promise<ProcessWagerResult | null> {
    const byKey = await this.repository.wagerByKey(em, input.idempotencyKey);
    if (byKey) {
      if (byKey.state.payloadHash !== hash) {
        throw new IdempotencyConflictError('Idempotency key has a different payload');
      }
      return result(byKey, true);
    }
    const byExternal = await this.repository.wagerByExternal(em, input.payload.providerId,
      input.payload.externalTransactionId);
    if (byExternal) {
      if (byExternal.state.idempotencyKey === input.idempotencyKey) {
        if (byExternal.state.payloadHash !== hash) {
          throw new IdempotencyConflictError('Idempotency key has a different payload');
        }
        return result(byExternal, true);
      }
      throw new ExternalTransactionConflictError('External transaction ID already exists');
    }
    return null;
  }
}
