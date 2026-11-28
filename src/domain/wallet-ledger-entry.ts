import { Money } from './money';
import { WalletMovement } from './wallet';

export class InvalidLedgerEntryError extends Error {}

export interface WalletLedgerEntryState extends WalletMovement {
  id: string;
  walletId: string;
  transactionId: string;
  createdAt: string;
}

export class WalletLedgerEntry {
  private constructor(private readonly state: WalletLedgerEntryState) {
    Object.freeze(state);
    Object.freeze(this);
  }

  static create(state: WalletLedgerEntryState): WalletLedgerEntry {
    if (!state.amount.isPositive() || state.balanceBefore.isNegative()
      || state.balanceAfter.isNegative() || !Number.isSafeInteger(state.walletVersion)
      || state.walletVersion < 1) {
      throw new InvalidLedgerEntryError('Invalid ledger values');
    }

    try {
      const expected = state.direction === 'CREDIT'
        ? state.balanceBefore.add(state.amount)
        : state.balanceBefore.subtract(state.amount);
      if (!expected.equals(state.balanceAfter)) {
        throw new InvalidLedgerEntryError('Ledger balance does not reconcile');
      }
    } catch {
      throw new InvalidLedgerEntryError('Ledger balance does not reconcile');
    }

    return new WalletLedgerEntry({ ...state });
  }

  static rehydrate(state: WalletLedgerEntryState): WalletLedgerEntry {
    return WalletLedgerEntry.create(state);
  }

  get id(): string { return this.state.id; }
  get walletId(): string { return this.state.walletId; }
  get transactionId(): string { return this.state.transactionId; }
  get direction(): WalletMovement['direction'] { return this.state.direction; }
  get amount(): Money { return this.state.amount; }
  get balanceBefore(): Money { return this.state.balanceBefore; }
  get balanceAfter(): Money { return this.state.balanceAfter; }
  get walletVersion(): number { return this.state.walletVersion; }
  get createdAt(): string { return this.state.createdAt; }
}
