import 'reflect-metadata';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';

async function migrate(): Promise<void> {
  const orm = await MikroORM.init({
    clientUrl: process.env.DATABASE_URL ?? 'postgresql://jungle:jungle@localhost:5432/jungle',
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: { path: './migrations', pathTs: './migrations' },
  });
  try {
    await orm.migrator.up();
  } finally {
    await orm.close(true);
  }
}

void migrate().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
