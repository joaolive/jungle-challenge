import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import mikroOrmConfig from '../mikro-orm.config';
import { OpenWallet } from './application/open-wallet';
import { WalletController } from './infrastructure/http/wallet.controller';
import { GetWallet } from './application/get-wallet';
import { ReconcileWallet } from './application/reconcile-wallet';
import { ListLedger } from './application/list-ledger';
import { HealthController } from './infrastructure/http/health.controller';

@Module({
  imports: [MikroOrmModule.forRoot(mikroOrmConfig)],
  controllers: [WalletController, HealthController],
  providers: [OpenWallet, GetWallet, ReconcileWallet, ListLedger],
})
export class AppModule {}
