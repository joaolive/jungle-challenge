import { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';

interface BodyParserError { status?: number; type?: string }
interface HttpResponse { status(code: number): { json(body: object): void } }

export function configureHttp(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '64kb' });
  app.use((error: BodyParserError, _request: unknown,
    response: HttpResponse, next: (error?: unknown) => void): void => {
    if (error.status !== 413 || error.type !== 'entity.too.large') {
      next(error);
      return;
    }
    response.status(400).json({
      code: 'INVALID_PAYLOAD',
      message: 'JSON body exceeds 64 KiB',
      correlationId: randomUUID(),
    });
  });
}
