import { EntityManager } from '@mikro-orm/core';
import { IntegrationEvent } from '../domain/integration-events';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { WagerTransaction } from '../domain/wager-transaction';
import { Wallet } from '../domain/wallet';

export interface DueReference { id: string; walletId: string }
export interface LedgerCursorPosition { createdAt: string; id: string }
export interface LedgerTotal { calculatedCents: string; entryCount: number }

export abstract class FinancialRepository {
  abstract wallet(em: EntityManager, id: string, lock?: boolean): Promise<Wallet | null>;
  abstract wagerById(em: EntityManager, id: string, lock?: boolean): Promise<WagerTransaction | null>;
  abstract wagerByExternal(em: EntityManager, providerId: string,
    externalId: string): Promise<WagerTransaction | null>;
  abstract wagerByKey(em: EntityManager, idempotencyKey: string): Promise<WagerTransaction | null>;
  abstract hasProcessedReversal(em: EntityManager, referenceId: string): Promise<boolean>;
  abstract dueReferences(em: EntityManager): Promise<DueReference[]>;
  abstract deferFailedReference(em: EntityManager, id: string): Promise<void>;
  abstract ledgerPage(em: EntityManager, walletId: string, limit: number,
    cursor: LedgerCursorPosition | null): Promise<WalletLedgerEntry[]>;
  abstract ledgerTotal(em: EntityManager, walletId: string): Promise<LedgerTotal>;
  abstract setReadOnlySnapshot(em: EntityManager): Promise<void>;
  abstract insertWallet(em: EntityManager, wallet: Wallet): Promise<void>;
  abstract updateWallet(em: EntityManager, wallet: Wallet): Promise<void>;
  abstract insertWager(em: EntityManager, wager: WagerTransaction): Promise<void>;
  abstract finishWager(em: EntityManager, wager: WagerTransaction): Promise<void>;
  abstract rescheduleWager(em: EntityManager, wager: WagerTransaction): Promise<void>;
  abstract insertLedger(em: EntityManager, entry: WalletLedgerEntry): Promise<void>;
  abstract insertOutbox(em: EntityManager, event: IntegrationEvent<object>): Promise<void>;
  abstract insertOrGetInboxHash(em: EntityManager, consumerName: string,
    messageId: string, hash: string): Promise<string>;
}
