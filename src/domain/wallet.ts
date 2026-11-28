import { Money } from './money';

export class InvalidWalletMovementError extends Error {}
export class InvalidWalletStateError extends Error {}
export class InsufficientFundsError extends Error {}

export interface WalletState {
  id: string;
  playerId: string;
  balance: Money;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WalletMovement {
  direction: 'CREDIT' | 'DEBIT';
  amount: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion: number;
}

export class Wallet {
  private constructor(private readonly state: WalletState) {
    if (state.balance.isNegative() || !Number.isSafeInteger(state.version) || state.version < 1) {
      throw new InvalidWalletStateError('Invalid wallet balance or version');
    }
    Object.freeze(state);
    Object.freeze(this);
  }

  static open(props: Omit<WalletState, 'version' | 'updatedAt'>): Wallet {
    return new Wallet({ ...props, version: 1, updatedAt: props.createdAt });
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet({ ...state });
  }

  get id(): string { return this.state.id; }
  get playerId(): string { return this.state.playerId; }
  get balance(): Money { return this.state.balance; }
  get version(): number { return this.state.version; }
  get createdAt(): string { return this.state.createdAt; }
  get updatedAt(): string { return this.state.updatedAt; }

  credit(amount: Money, at: string): { wallet: Wallet; movement: WalletMovement } {
    this.assertPositive(amount);
    return this.move(amount, this.balance.add(amount), 'CREDIT', at);
  }

  debit(amount: Money, at: string): { wallet: Wallet; movement: WalletMovement } {
    this.assertPositive(amount);
    if (this.balance.isLessThan(amount)) {
      throw new InsufficientFundsError('Insufficient wallet balance');
    }
    return this.move(amount, this.balance.subtract(amount), 'DEBIT', at);
  }

  private assertPositive(amount: Money): void {
    if (!amount.isPositive()) {
      throw new InvalidWalletMovementError('Movement amount must be positive');
    }
  }

  private move(
    amount: Money,
    balanceAfter: Money,
    direction: WalletMovement['direction'],
    at: string,
  ): { wallet: Wallet; movement: WalletMovement } {
    const version = this.version + 1;
    return {
      wallet: Wallet.rehydrate({ ...this.state, balance: balanceAfter, version, updatedAt: at }),
      movement: Object.freeze({
        direction,
        amount,
        balanceBefore: this.balance,
        balanceAfter,
        walletVersion: version,
      }),
    };
  }
}
