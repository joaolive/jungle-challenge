import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { settleWager } from '../domain/settle-wager';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WalletBalanceChanged, WagerTransactionProcessed,
  WagerTransactionRejected } from '../domain/integration-events';
import { FinancialRepository } from './financial-repository';

@Injectable()
export class RetryPendingReference {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(FinancialRepository) private readonly repository: FinancialRepository,
  ) {}

  async runDueOnce(): Promise<number> {
    const em = this.orm.em.fork();
    const due = await this.repository.dueReferences(em);
    let handled = 0;
    for (const item of due) {
      try {
        if (await this.retryOne(item.id, item.walletId)) handled += 1;
      } catch (error) {
        let rescheduleError: unknown;
        try {
          await this.repository.deferFailedReference(this.orm.em.fork(), item.id);
        } catch (failure) {
          rescheduleError = failure;
        }
        if (process.env.LOG_ENABLED !== '0') {
          process.stderr.write(JSON.stringify({
            timestamp: new Date().toISOString(), level: 'error',
            component: 'pending_reference_worker',
            event: rescheduleError === undefined ? 'item_retry_scheduled' : 'item_reschedule_failed',
            transactionId: item.id, walletId: item.walletId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
            ...(rescheduleError === undefined ? {} : {
              rescheduleErrorName: rescheduleError instanceof Error
                ? rescheduleError.name : 'UnknownError',
            }),
          }) + '\n');
        }
      }
    }
    return handled;
  }

  private async retryOne(id: string, walletId: string): Promise<boolean> {
    return this.orm.em.fork().transactional(async (em) => {
      const wallet = await this.repository.wallet(em, walletId, true);
      if (!wallet) return false;
      const transaction = await this.repository.wagerById(em, id, true);
      if (!transaction || transaction.state.status !== 'PENDING_REFERENCE'
        || transaction.state.nextAttemptAt === null
        || new Date(transaction.state.nextAttemptAt).getTime() > Date.now()) return false;
      const externalReferenceId = transaction.state.referenceExternalTransactionId;
      const reference = externalReferenceId === null ? null
        : await this.repository.wagerByExternal(
          em, transaction.state.providerId!, externalReferenceId);
      const directReversalExists = reference === null ? false
        : await this.repository.hasProcessedReversal(em, reference.state.id);
      const now = new Date();
      const at = now.toISOString();
      const delay = Math.min(5_000 * 2 ** (transaction.state.retryCount + 1), 300_000);
      const settled = settleWager({
        wallet, transaction, reference,
        directReversalExists,
        at,
        nextAttemptAt: new Date(now.getTime() + delay).toISOString(),
        expiresAt: transaction.state.expiresAt!,
      });
      const state = settled.transaction.state;
      if (state.status === 'PENDING_REFERENCE') {
        await this.repository.rescheduleWager(em, settled.transaction);
        return true;
      }
      await this.repository.finishWager(em, settled.transaction);
      if (settled.movement !== null) {
        const ledger = WalletLedgerEntry.create({
          id: randomUUID(), walletId, transactionId: id,
          ...settled.movement, createdAt: at,
        });
        await this.repository.updateWallet(em, settled.wallet);
        await this.repository.insertLedger(em, ledger);
      }
      const metadata = { eventId: randomUUID(), correlationId: randomUUID(), occurredAt: at };
      const event = state.status === 'PROCESSED'
        ? WagerTransactionProcessed.create(metadata, settled.transaction)
        : WagerTransactionRejected.create(metadata, settled.transaction);
      const events = settled.movement === null ? [event] : [event,
        WalletBalanceChanged.create({ ...metadata, eventId: randomUUID() },
          walletId, id, settled.movement)];
      for (const integrationEvent of events) {
        await this.repository.insertOutbox(em, integrationEvent);
      }
      return true;
    });
  }
}
