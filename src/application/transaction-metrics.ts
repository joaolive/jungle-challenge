export abstract class TransactionMetrics {
  abstract lockConflict(error: unknown): void;
}
