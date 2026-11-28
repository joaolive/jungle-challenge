export interface MoneyProps {
  amount: string;
  currency: string;
}

export class InvalidMoneyError extends Error {}
export class CurrencyMismatchError extends Error {}
export class MoneyOverflowError extends Error {}

const MAX_CENTS = 9_223_372_036_854_775_807n;

export class Money {
  private constructor(
    private readonly cents: bigint,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    const parts = /^(0|[1-9]\d*)\.(\d{2})$/.exec(props.amount);
    if (!parts) {
      throw new InvalidMoneyError('Invalid decimal amount');
    }
    if (!/^[A-Z]{3}$/.test(props.currency)) {
      throw new InvalidMoneyError('Invalid currency');
    }
    const cents = BigInt(parts[1]!) * 100n + BigInt(parts[2]!);
    if (cents > MAX_CENTS) {
      throw new MoneyOverflowError('Amount exceeds bigint range');
    }
    return new Money(cents, props.currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: '0.00', currency });
  }

  static fromCents(cents: string, currency: string): Money {
    if (!/^-?(0|[1-9]\d*)$/.test(cents) || !/^[A-Z]{3}$/.test(currency)) {
      throw new InvalidMoneyError('Invalid persisted money');
    }
    return Money.checked(BigInt(cents), currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.cents + other.cents, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.cents - other.cents, this.currency);
  }

  negate(): Money {
    return Money.checked(-this.cents, this.currency);
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.cents < other.cents;
  }

  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.cents === other.cents;
  }

  toString(): string {
    return `${this.toJSON().amount} ${this.currency}`;
  }

  toJSON(): MoneyProps {
    const absolute = this.cents < 0n ? -this.cents : this.cents;
    const units = absolute / 100n;
    const fraction = (absolute % 100n).toString().padStart(2, '0');
    const sign = this.cents < 0n ? '-' : '';
    return { amount: `${sign}${units}.${fraction}`, currency: this.currency };
  }

  private static checked(cents: bigint, currency: string): Money {
    if (cents > MAX_CENTS || cents < -MAX_CENTS) {
      throw new MoneyOverflowError('Amount exceeds bigint range');
    }
    return new Money(cents, currency);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError('Currency mismatch');
    }
  }
}
