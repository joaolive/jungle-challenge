import { MikroORM } from '@mikro-orm/core';
import { Controller, Get, Header, Inject } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MetricsRegistry } from '../observability/metrics-registry';
import { SqsQueueMonitor } from '../observability/sqs-queue-monitor';
import { rethrowDatabaseUnavailable } from './database-error-response';

interface StatusRow { status: string; count: string }
interface TransitionRow { event_type: string; count: string }
interface AggregateRow { outbox_retries: string; outbox_lag_seconds: string; pending_retries: string }

@Controller()
export class MetricsController {
  private readonly dlqName = process.env.SQS_DLQ_QUEUE_NAME ?? 'wager-transactions-dlq.fifo';

  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    private readonly registry: MetricsRegistry,
    private readonly queueMonitor: SqsQueueMonitor,
  ) {}

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics(): Promise<string> {
    let dlqDepth: number | undefined;
    try {
      dlqDepth = await this.queueMonitor.depth(this.dlqName);
    } catch {
      // Keep database and local metrics available while SQS is down.
    }
    const connection = this.orm.em.fork().getConnection();
    let statuses: StatusRow[];
    let transitions: TransitionRow[];
    let aggregate: AggregateRow;
    try {
      [statuses, transitions, aggregate] = await Promise.all([
      connection.execute<StatusRow>(`
        select status, count(*)::text as count
        from wager_transactions group by status`, [], 'all') as Promise<StatusRow[]>,
      connection.execute<TransitionRow>(`
        select event_type, count(*)::text as count
        from outbox_messages
        where event_type in ('WagerTransactionPendingReference',
          'WagerTransactionProcessed', 'WagerTransactionRejected')
        group by event_type`, [], 'all') as Promise<TransitionRow[]>,
      connection.execute<AggregateRow>(`
        select
          (select coalesce(sum(greatest(attempts - 1, 0)), 0)::text
            from outbox_messages) as outbox_retries,
          (select coalesce(extract(epoch from now() - min(occurred_at)), 0)::text
            from outbox_messages where published_at is null) as outbox_lag_seconds,
          (select coalesce(sum(retry_count), 0)::text
            from wager_transactions) as pending_retries`, [], 'get') as Promise<AggregateRow>,
      ]);
    } catch (error) {
      rethrowDatabaseUnavailable(error, randomUUID());
      throw error;
    }
    const counts = new Map(statuses.map((row) => [row.status, row.count]));
    const transitionCounts = new Map(transitions.map((row) => [row.event_type, row.count]));
    const eventForStatus: Record<string, string> = {
      PENDING_REFERENCE: 'WagerTransactionPendingReference',
      PROCESSED: 'WagerTransactionProcessed',
      REJECTED: 'WagerTransactionRejected',
    };
    const statusesToReport = ['PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'];
    const lines = [
      '# TYPE jungle_wager_transactions gauge',
      ...statusesToReport
        .map((status) => `jungle_wager_transactions{status="${status}"} ${counts.get(status) ?? '0'}`),
      '# TYPE jungle_wager_status_transitions_total counter',
      ...statusesToReport.map((status) =>
        `jungle_wager_status_transitions_total{status="${status}"} ${transitionCounts.get(eventForStatus[status] ?? '') ?? '0'}`),
      '# TYPE jungle_outbox_retries gauge',
      `jungle_outbox_retries ${aggregate.outbox_retries}`,
      '# TYPE jungle_pending_reference_retries gauge',
      `jungle_pending_reference_retries ${aggregate.pending_retries}`,
      '# TYPE jungle_outbox_lag_seconds gauge',
      `jungle_outbox_lag_seconds ${aggregate.outbox_lag_seconds}`,
      '# TYPE jungle_dlq_probe_success gauge',
      `jungle_dlq_probe_success ${dlqDepth === undefined ? 0 : 1}`,
      ...(dlqDepth === undefined ? [] : [
        '# TYPE jungle_dlq_depth gauge',
        `jungle_dlq_depth ${dlqDepth}`,
      ]),
      ...this.registry.lines(),
    ];
    return `${lines.join('\n')}\n`;
  }
}
