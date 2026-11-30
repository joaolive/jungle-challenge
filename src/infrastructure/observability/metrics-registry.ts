import { Injectable } from '@nestjs/common';

type Source = 'http' | 'sqs';
const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

@Injectable()
export class MetricsRegistry {
  private readonly duplicates: Record<Source, number> = { http: 0, sqs: 0 };
  private sqsRetries = 0;
  private dlqManualSends = 0;
  private lockConflicts = 0;
  private reconciliationMismatches = 0;
  private durationCount = 0;
  private durationSum = 0;
  private readonly durationBuckets = buckets.map(() => 0);

  duplicate(source: Source): void { this.duplicates[source] += 1; }
  sqsRetry(): void { this.sqsRetries += 1; }
  dlqManualSend(): void { this.dlqManualSends += 1; }
  reconciliationMismatch(): void { this.reconciliationMismatches += 1; }

  lockConflict(error: unknown): void {
    const code = this.errorCode(error);
    if (code === '55P03' || code === '40P01' || code === '40001') {
      this.lockConflicts += 1;
    }
  }

  duration(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.durationCount += 1;
    this.durationSum += seconds;
    for (let index = 0; index < buckets.length; index += 1) {
      if (seconds <= buckets[index]!) this.durationBuckets[index]! += 1;
    }
  }

  lines(): string[] {
    return [
      '# TYPE jungle_duplicate_messages_total counter',
      `jungle_duplicate_messages_total{source="http"} ${this.duplicates.http}`,
      `jungle_duplicate_messages_total{source="sqs"} ${this.duplicates.sqs}`,
      '# TYPE jungle_sqs_retries_total counter',
      `jungle_sqs_retries_total ${this.sqsRetries}`,
      '# TYPE jungle_dlq_manual_sends_total counter',
      `jungle_dlq_manual_sends_total ${this.dlqManualSends}`,
      '# TYPE jungle_lock_conflicts_total counter',
      `jungle_lock_conflicts_total ${this.lockConflicts}`,
      '# TYPE jungle_reconciliation_mismatch_total counter',
      `jungle_reconciliation_mismatch_total ${this.reconciliationMismatches}`,
      '# TYPE jungle_wager_processing_seconds histogram',
      ...buckets.map((bucket, index) =>
        `jungle_wager_processing_seconds_bucket{le="${bucket}"} ${this.durationBuckets[index]}`),
      `jungle_wager_processing_seconds_bucket{le="+Inf"} ${this.durationCount}`,
      `jungle_wager_processing_seconds_sum ${this.durationSum}`,
      `jungle_wager_processing_seconds_count ${this.durationCount}`,
    ];
  }

  private errorCode(error: unknown): string | undefined {
    if (error === null || typeof error !== 'object') return undefined;
    const candidate = error as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string') return candidate.code;
    return candidate.cause === error ? undefined : this.errorCode(candidate.cause);
  }
}
