import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<
  string,
  { route_key: string; request_hash: string; response_status: number | null; response_body: unknown }
>();
let lockChain: Promise<void> = Promise.resolve();

vi.mock('./tenancy.js', () => ({
  withTenantTransaction: vi.fn(async (_scope: { userId: string }, op: (client: any) => Promise<any>) => {
    let release!: () => void;
    const prev = lockChain;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const mockClient = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
        if (sql.includes('FROM lp_idempotency_keys')) {
          const [userId, key] = params as [string, string];
          const row = store.get(`${userId}:${key}`);
          return { rows: row ? [row] : [] };
        }
        if (sql.includes('INSERT INTO lp_idempotency_keys')) {
          const [userId, routeKey, key, requestHash] = params as [string, string, string, string];
          if (!store.has(`${userId}:${key}`)) {
            store.set(`${userId}:${key}`, {
              route_key: routeKey,
              request_hash: requestHash,
              response_status: null,
              response_body: null
            });
          }
          return { rows: [] };
        }
        if (sql.includes('UPDATE lp_idempotency_keys')) {
          const [status, bodyJson, userId, key] = params as [number, string, string, string];
          const existing = store.get(`${userId}:${key}`);
          if (existing) {
            existing.response_status = status;
            existing.response_body = JSON.parse(bodyJson);
          }
          return { rows: [] };
        }
        return { rows: [] };
      })
    };
    try {
      return await op(mockClient);
    } finally {
      release();
    }
  })
}));

import { LpIdempotencyConflictError, withLpIdempotency } from './lp-idempotency.js';

const scope = { userId: '11111111-1111-4111-8111-111111111111' } as any;

beforeEach(() => {
  store.clear();
  lockChain = Promise.resolve();
});

describe('LP idempotency protection', () => {
  it('executes work once and replays identical cached results', async () => {
    const work = vi.fn(async () => ({ subscriptionId: 'sub-1' }));

    const first = await withLpIdempotency(
      scope,
      { routeKey: 'POST /v1/lp/copy/subscribe', idempotencyKey: 'idem-1', payload: { budget: 100 } },
      work
    );
    const second = await withLpIdempotency(
      scope,
      { routeKey: 'POST /v1/lp/copy/subscribe', idempotencyKey: 'idem-1', payload: { budget: 100 } },
      work
    );

    expect(first).toEqual({ replayed: false, statusCode: 200, body: { subscriptionId: 'sub-1' } });
    expect(second).toEqual({ replayed: true, statusCode: 200, body: { subscriptionId: 'sub-1' } });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('throws LpIdempotencyConflictError when reusing a key with a mismatched payload', async () => {
    const work = vi.fn(async () => ({ ok: true }));

    await withLpIdempotency(
      scope,
      { routeKey: 'POST /v1/lp/copy/subscribe', idempotencyKey: 'idem-2', payload: { budget: 100 } },
      work
    );

    await expect(
      withLpIdempotency(
        scope,
        { routeKey: 'POST /v1/lp/copy/subscribe', idempotencyKey: 'idem-2', payload: { budget: 500 } },
        work
      )
    ).rejects.toThrow(LpIdempotencyConflictError);

    expect(work).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent bursts on the same idempotency key so work executes at most once', async () => {
    let executions = 0;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        withLpIdempotency(
          scope,
          { routeKey: 'POST /v1/lp/copy/subscribe', idempotencyKey: 'idem-burst', payload: { budget: 250 } },
          async () => {
            executions += 1;
            return { subscriptionId: 'sub-burst', execution: executions };
          }
        )
      )
    );

    expect(executions).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(9);
    expect(results.every((r) => r.body.subscriptionId === 'sub-burst')).toBe(true);
  });
});
