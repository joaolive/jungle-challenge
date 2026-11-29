import { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';

interface BodyParserError { status?: number; type?: string }
interface HttpResponse { status(code: number): { json(body: object): void } }

export function configureHttp(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '64kb' });
  app.use((error: BodyParserError, _request: unknown,
    response: HttpResponse, next: (error?: unknown) => void): void => {
    const tooLarge = error.status === 413 && error.type === 'entity.too.large';
    const malformed = error.status === 400 && error.type === 'entity.parse.failed';
    if (!tooLarge && !malformed) {
      next(error);
      return;
    }
    response.status(400).json({
      code: 'INVALID_PAYLOAD',
      message: tooLarge ? 'JSON body exceeds 64 KiB' : 'Malformed JSON body',
      correlationId: randomUUID(),
    });
  });
}
