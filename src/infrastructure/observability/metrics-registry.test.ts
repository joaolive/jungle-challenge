import { expect, test } from 'bun:test';
import { MetricsRegistry } from './metrics-registry';

test('counts retryable lock errors through SQL state and nested driver errors', () => {
  const metrics = new MetricsRegistry();
  metrics.lockConflict({ sqlState: '40P01' });
  metrics.lockConflict({ previous: { code: '55P03' } });
  metrics.lockConflict({ code: 'XX000' });
  expect(metrics.lines()).toContain('jungle_lock_conflicts_total 2');
});
