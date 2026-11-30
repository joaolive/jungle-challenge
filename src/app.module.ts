import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import mikroOrmConfig from '../mikro-orm.config';
import { OpenWallet } from './application/open-wallet';
import { WalletController } from './infrastructure/http/wallet.controller';
import { GetWallet } from './application/get-wallet';
import { ReconcileWallet } from './application/reconcile-wallet';
import { ListLedger } from './application/list-ledger';
import { HealthController } from './infrastructure/http/health.controller';
import { ProviderWagerController, WagerController } from './infrastructure/http/wager.controller';
import { ProcessWager } from './application/process-wager';
import { GetWagerTransaction } from './application/get-wager-transaction';
import { RetryPendingReference } from './application/retry-pending-reference';
import { PendingReferencePoller } from './infrastructure/workers/pending-reference-poller';
import { OutboxPublisher } from './infrastructure/workers/outbox-publisher';
import { OutboxPoller } from './infrastructure/workers/outbox-poller';
import { SqsWagerConsumer } from './infrastructure/workers/sqs-wager-consumer';
import { SqsWagerPoller } from './infrastructure/workers/sqs-wager-poller';
import { MetricsRegistry } from './infrastructure/observability/metrics-registry';
import { MetricsController } from './infrastructure/http/metrics.controller';
import { StructuredLogger } from './infrastructure/observability/structured-logger';
import { ProviderIdentityGuard } from './infrastructure/http/provider-identity.guard';
import { FinancialRepository } from './application/financial-repository';
import { PostgresFinancialRepository } from './infrastructure/persistence/postgres-financial-repository';
import { TransactionMetrics } from './application/transaction-metrics';
import { SqsQueueMonitor } from './infrastructure/observability/sqs-queue-monitor';

@Module({
  imports: [MikroOrmModule.forRootAsync({
    useFactory: () => ({
      ...mikroOrmConfig,
      clientUrl: process.env.DATABASE_URL ?? 'postgresql://jungle:jungle@localhost:5432/jungle',
    }),
  })],
  controllers: [WalletController, HealthController, WagerController,
    ProviderWagerController, MetricsController],
  providers: [OpenWallet, GetWallet, ReconcileWallet, ListLedger, ProcessWager,
    GetWagerTransaction, RetryPendingReference, PendingReferencePoller,
    OutboxPublisher, OutboxPoller, SqsWagerConsumer, SqsWagerPoller,
    MetricsRegistry, StructuredLogger, SqsQueueMonitor, ProviderIdentityGuard,
    { provide: TransactionMetrics, useExisting: MetricsRegistry },
    { provide: FinancialRepository, useClass: PostgresFinancialRepository }],
})
export class AppModule {}
