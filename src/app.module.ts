import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import mikroOrmConfig from '../mikro-orm.config';
import { OpenWallet } from './application/open-wallet';
import { WalletController } from './infrastructure/http/wallet.controller';

@Module({
  imports: [MikroOrmModule.forRoot(mikroOrmConfig)],
  controllers: [WalletController],
  providers: [OpenWallet],
})
export class AppModule {}
