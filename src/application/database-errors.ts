import { ConnectionException, DeadlockException, LockWaitTimeoutException } from '@mikro-orm/core';

function codes(error: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  let current = error;
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; sqlState?: unknown; cause?: unknown; previous?: unknown };
    if (typeof value.code === 'string') found.push(value.code);
    if (typeof value.sqlState === 'string') found.push(value.sqlState);
    current = value.cause ?? value.previous;
  }
  return found;
}

export function isRetryableTransactionError(error: unknown): boolean {
  return error instanceof DeadlockException || error instanceof LockWaitTimeoutException
    || codes(error).some((code) => code === '40P01' || code === '40001' || code === '55P03');
}

export function isDatabaseUnavailable(error: unknown): boolean {
  if (error instanceof ConnectionException || isRetryableTransactionError(error)) return true;
  return codes(error).some((code) => code.startsWith('08')
    || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH',
      'ENETUNREACH', 'ENOTFOUND', '57P01', '53300', '53400'].includes(code));
}
