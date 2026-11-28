import { describe, expect, test } from 'bun:test';
import { StructuredLogger } from './structured-logger';

describe('StructuredLogger', () => {
  test('serializes correlation and entity IDs as JSON without financial payload fields', () => {
    const line = StructuredLogger.format('info', 'wager_http', 'processed', {
      correlationId: 'corr-1', providerId: 'provider-1', walletId: 'wallet-1',
      transactionId: 'txn-1', status: 'PROCESSED', replay: false,
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: 'info', component: 'wager_http', event: 'processed',
      correlationId: 'corr-1', transactionId: 'txn-1', status: 'PROCESSED',
    });
    expect(line).not.toContain('amount');
    expect(line).not.toContain('balance');
  });
});
