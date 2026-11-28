import { ServiceUnavailableException } from '@nestjs/common';
import { isDatabaseUnavailable } from '../../application/database-errors';

export function rethrowDatabaseUnavailable(error: unknown, correlationId: string): void {
  if (!isDatabaseUnavailable(error)) return;
  throw new ServiceUnavailableException({
    code: 'DEPENDENCY_UNAVAILABLE',
    message: 'PostgreSQL is temporarily unavailable',
    correlationId,
  });
}
