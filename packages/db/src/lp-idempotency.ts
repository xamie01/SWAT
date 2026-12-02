import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTenantTransaction, type UserScope } from './tenancy.js';

export class LpIdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(message = 'Idempotency-Key was already used with a different request payload') {
    super(message);
    this.name = 'LpIdempotencyConflictError';
  }
}

export interface LpIdempotencyInput {
  readonly routeKey: string;
  readonly idempotencyKey: string;
  readonly payload: unknown;
}

export interface LpIdempotentResult<T> {
  readonly replayed: boolean;
  readonly statusCode: number;
  readonly body: T;
}

function stableHash(routeKey: string, payload: unknown): string {
  const serialized = JSON.stringify(payload === undefined ? null : payload);
  return createHash('sha256').update(`${routeKey}\n${serialized}`).digest('hex');
}

interface IdempotencyRow {
  route_key: string;
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
}

/**
 * Executes `work` at most once per `(user_id, idempotency_key)` within the active
 * tenant transaction. Rejects key reuse across mismatched route/payload shapes.
 */
export async function executeClientLpIdempotent<T>(
  client: PoolClient,
  userId: string,
  input: LpIdempotencyInput,
  work: () => Promise<{ readonly statusCode?: number; readonly body: T }>
): Promise<LpIdempotentResult<T>> {
  const requestHash = stableHash(input.routeKey, input.payload);
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lp:idem:${userId}:${input.idempotencyKey}`]);

  const existing = await client.query<IdempotencyRow>(
    `SELECT route_key, request_hash, response_status, response_body
       FROM lp_idempotency_keys
      WHERE user_id = $1 AND idempotency_key = $2
      FOR UPDATE`,
    [userId, input.idempotencyKey]
  );

  const row = existing.rows[0];
  if (row) {
    if (row.route_key !== input.routeKey || row.request_hash !== requestHash) {
      throw new LpIdempotencyConflictError();
    }
    if (row.response_status !== null) {
      return {
        replayed: true,
        statusCode: row.response_status,
        body: row.response_body as T
      };
    }
  } else {
    await client.query(
      `INSERT INTO lp_idempotency_keys (user_id, route_key, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
      [userId, input.routeKey, input.idempotencyKey, requestHash]
    );
  }

  const outcome = await work();
  const statusCode = outcome.statusCode ?? 200;
  await client.query(
    `UPDATE lp_idempotency_keys
        SET response_status = $1, response_body = $2::jsonb
      WHERE user_id = $3 AND idempotency_key = $4`,
    [statusCode, JSON.stringify(outcome.body), userId, input.idempotencyKey]
  );

  return {
    replayed: false,
    statusCode,
    body: outcome.body
  };
}

/**
 * Runs an idempotent state-changing LP operation inside a forced-RLS transaction.
 */
export async function withLpIdempotency<T>(
  scope: UserScope,
  input: LpIdempotencyInput,
  work: () => Promise<T>
): Promise<LpIdempotentResult<T>> {
  return withTenantTransaction(scope, async (client) =>
    executeClientLpIdempotent(client, scope.userId, input, async () => ({
      statusCode: 200,
      body: await work()
    }))
  );
}
