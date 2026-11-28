import { MikroORM } from '@mikro-orm/core';
import { Controller, Get, Header, Inject } from '@nestjs/common';
import { MetricsRegistry } from '../observability/metrics-registry';

interface StatusRow { status: string; count: string }
interface TransitionRow { event_type: string; count: string }
interface AggregateRow { outbox_retries: string; outbox_lag_seconds: string; pending_retries: string }

@Controller()
export class MetricsController {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    private readonly registry: MetricsRegistry,
  ) {}

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics(): Promise<string> {
    const connection = this.orm.em.fork().getConnection();
    const [statuses, transitions, aggregate] = await Promise.all([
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
      ...this.registry.lines(),
    ];
    return `${lines.join('\n')}\n`;
  }
}
