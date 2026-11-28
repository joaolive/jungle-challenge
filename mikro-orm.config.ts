import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { inboxRecordSchema, ledgerRecordSchema, outboxRecordSchema,
  wagerRecordSchema, walletRecordSchema } from './src/infrastructure/persistence/financial-records';

export default defineConfig({
  clientUrl:
    process.env.DATABASE_URL ??
    'postgresql://jungle:jungle@localhost:5432/jungle',
  entities: [walletRecordSchema, wagerRecordSchema, ledgerRecordSchema,
    inboxRecordSchema, outboxRecordSchema],
  extensions: [Migrator],
  migrations: {
    path: './migrations',
    pathTs: './migrations',
  },
});
