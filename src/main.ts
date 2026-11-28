import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { StructuredLogger } from './infrastructure/observability/structured-logger';
import { configureHttp } from './infrastructure/http/configure-http';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new StructuredLogger(),
  });
  configureHttp(app);
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  const port = Number(process.env.PORT ?? '3000');
  await app.listen(port, '0.0.0.0');
  new StructuredLogger().info('app', 'started');
}

void bootstrap();
