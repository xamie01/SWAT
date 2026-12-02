import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  scopedQuery: vi.fn(),
  withTenantTransaction: vi.fn(),
  clientQuery: vi.fn()
}));
vi.mock('./tenancy.js', () => ({
  scopedQuery: mocks.scopedQuery,
  withTenantTransaction: mocks.withTenantTransaction
}));
import {
  createLpCopySubscription,
  getLpCopySubscription,
  listLpCopySubscriptions,
  listLpCopyExecutions,
  listActiveFollowersForMaster,
  createLpCopyExecution,
  updateLpCopyExecutionStatus
} from './lp-copy-trading.js';
import { QuotaExceededError } from './subscriptions.js';

const scope = { userId: 'alice' } as any;
const row = {
  id: 'sub',
  user_id: 'alice',
  master_wallet_address: 'solana:master',
  chain: 'solana',
  venue: 'meteora-dlmm',
  allocated_budget_usd: '10',
  max_capital_per_position_usd: '6',
  status: 'active',
  created_at: new Date(),
  updated_at: new Date()
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.scopedQuery.mockResolvedValue([row]);
  mocks.clientQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM users WHERE id')) return { rows: [{ tier: 'free', tier_expires_at: null }] };
    if (sql.includes('FROM lp_copy_subscriptions') && sql.includes('FOR UPDATE')) return { rows: [] };
    if (sql.includes('COUNT(*)::text')) return { rows: [{ count: '0' }] };
    if (sql.includes('INSERT INTO lp_copy_subscriptions')) return { rows: [row] };
    return { rows: [] };
  });
  mocks.withTenantTransaction.mockImplementation(async (_scope: unknown, op: (c: { query: typeof mocks.clientQuery }) => Promise<unknown>) =>
    op({ query: mocks.clientQuery })
  );
});

describe('LP copy tenant configuration versus exact acquisition authority', () => {
  it('subscription locks user, verifies quota in-tx, and passes principal scope', async () => {
    await createLpCopySubscription(scope, {
      masterWalletAddress: 'solana:master',
      chain: 'solana',
      venue: 'meteora-dlmm',
      allocatedBudgetUsd: 10,
      maxCapitalPerPositionUsd: 6
    });
    await getLpCopySubscription(scope, 'sub');
    await listLpCopySubscriptions(scope);
    await listLpCopyExecutions(scope);
    expect(mocks.withTenantTransaction.mock.calls.every(call => call[0] === scope)).toBe(true);
    expect(mocks.scopedQuery.mock.calls.every(call => call[0] === scope)).toBe(true);
    expect(mocks.clientQuery.mock.calls.some(([sql]) => String(sql).includes('FOR UPDATE'))).toBe(true);
  });

  it('rejects LP copy subscription when tier quota is exhausted under lock', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users WHERE id')) return { rows: [{ tier: 'free', tier_expires_at: null }] };
      if (sql.includes('FROM lp_copy_subscriptions') && sql.includes('FOR UPDATE')) return { rows: [] };
      if (sql.includes('COUNT(*)::text')) return { rows: [{ count: '3' }] };
      return { rows: [] };
    });
    await expect(
      createLpCopySubscription(scope, {
        masterWalletAddress: 'solana:master4',
        chain: 'solana',
        venue: 'meteora-dlmm',
        allocatedBudgetUsd: 10,
        maxCapitalPerPositionUsd: 6
      })
    ).rejects.toThrow(QuotaExceededError);
  });

  it.each([NaN, Infinity, 0, -1])('invalid numeric legacy budget %s cannot configure subscription', async allocatedBudgetUsd => {
    await expect(
      createLpCopySubscription(scope, {
        masterWalletAddress: 'solana:master',
        chain: 'solana',
        venue: 'meteora-dlmm',
        allocatedBudgetUsd,
        maxCapitalPerPositionUsd: 6
      })
    ).rejects.toThrow('positive');
    expect(mocks.withTenantTransaction).not.toHaveBeenCalled();
  });

  it('unscoped legacy financial execution/status and cross-tenant follower enumeration refuse', async () => {
    await expect(
      createLpCopyExecution({ subscriptionId: 'sub', userId: 'alice', masterPositionId: 'master', chain: 'solana', action: 'mint', status: 'executed' })
    ).rejects.toThrow('atomic exact');
    await expect(updateLpCopyExecutionStatus('id', 'executed')).rejects.toThrow('durable exact');
    await expect(listActiveFollowersForMaster('solana:master', 'solana', 'meteora-dlmm')).rejects.toThrow('separately reviewed');
    expect(mocks.scopedQuery).not.toHaveBeenCalled();
  });
});
