export * from './custody-contract.js';
export * from './custody-enrollment.js';
export * from './custody-execution.js';
export * from './custody-store.js';
export * from './withdrawal-contract.js';
export * from './withdrawal-store.js';
export * from './withdrawal-service.js';
export * from './reducing-contract.js';
export * from './reducing-service.js';
export * from './lp-exact.js';
export * from './lp-paper-service.js';
export * from './lp-paper-store.js';
export * from './fanout-worker-descriptor.js';
export * from './worker-valuation-corrections.js';
export * from './exact-follower-sizing.js';
export * from './obligation-runtime-capability.js';
export * from './runtime-exact-decimal.js';
export * from './source-sell-lot-allocation.js';
export * from './source-verification.js';
export * from './source-verification-store.js';
export * from './lp-lifecycle.js';
export * from './jito-pending.js';
export * from './jito-receipt.js';
export * from './jito-store.js';
export * from './worker-execution.js';
export * from './worker-settlement.js';
export * from './worker-policy.js';
export type { PoolClient } from 'pg';
export * from './package24-delivery-notifications.js';
export * from './client.js';
export * from './transaction.js';
export * from './numeric.js';
export * from './wallets.js';
export * from './signals.js';
export * from './transactions.js';
export * from './trades.js';
export * from './relationships.js';
export * from './pnl-queries.js';
export * from './scoring-queries.js';
export * from './polymarket-perps.js';
export * from './discovery-queries.js';
export * from './clustering-queries.js';
export * from './polymarket.js';
export * from './polymarket-resolution-polling.js';
export * from './polymarket-redemptions.js';
export * from './ingestion-health.js';
export * from './execution-config.js';
export * from './chain-certifications.js';
export * from './attribution-queries.js';
export * from './copy-trade-lifecycle.js';
export * from './copy-eligibility.js';
export * from './circuit-breaker.js';
export * from './risk-policy.js';
export * from './stop-loss.js';
export * from './evm-nonce.js';
export * from './position-cap.js';
export * from './forward-only.js';
export * from './independence.js';
export * from './independence-queries.js';
export * from './master-capacity.js';
/**
 * Active-follower counts per (master, chain) -- the `activeFollowerCount` input
 * `master-capacity.js` needs. Separate from `master-membership.js`: that counts
 * ordinals, this counts the orders a fan-out implies (S4-M6).
 */
export * from './master-followers.js';
export * from './user-execution-settings.js';
export * from './user-balances.js';
export * from './execution-grants.js';
export * from './tracking-difference.js';
export * from './credentials.js';
export * from './tenancy.js';
export { createCheckedAuthTransaction, createOwnedAuthStore, assertAuthIdentity,
  AuthCommitUncertainError, AuthSessionRequiredError, AUTH_IDENTITY_SQL, AUTH_RESET_SQL, AUTH_POOL_RESET_SQL } from './auth-owned.js';
export type { AuthQueryClient, AuthClientLease, OwnedAuthTransaction, OwnedAuthStore,
  AuthAdmission, AuthRequestContext } from './auth-owned.js';
// Legacy users authentication exports are @deprecated under 087. Production
// consumers must inject the checked direct-auth leaf above; no ACL restoration.
export * from './users.js';
export * from './auth-identity.js';
export * from './auth-wallets.js';
export * from './audit-log.js';
export * from './seed-admin.js';
export * from './subscriptions.js';
export * from './lot-allocation.js';
export * from './close-all.js';

/**
 * LP Dashboard (migration `059`, `apps/lp`). Pool discovery cache, per-user
 * guardrail config, the position state machine (code half in `@swat/shared`
 * `lp-lifecycle.js`, SQL half in the `059` trigger), and tracked-wallet
 * storage. Per-user functions take a `UserScope`; the pool cache and tracked
 * wallets have no tenant column and take none.
 */
export * from './lp-pools.js';
export * from './lp-guardrails.js';
export * from './lp-positions.js';
export * from './lp-tracked-wallets.js';
export * from './lp-copy-trading.js';
export * from './lp-idempotency.js';

/**
 * Quote-leg valuation (S4-M35).
 *
 * `copy_execution_evidence.quote_quantity` was a mixed-unit column -- USD on
 * Polymarket and paper, SOL on Solana live, ETH on robinhood live -- and
 * `cost_basis_usd` accumulated all four. One conversion rule lives here so the
 * executor and the lifecycle rebuild cannot disagree about what a number means.
 */
export * from './quote-valuation.js';

/**
 * Polymarket position-exit race (S4-M19).
 *
 * A master's sell and a market resolution are independent exit triggers that can
 * fire moments apart; these claim one winner per position rather than one per
 * trigger.
 */
export * from './polymarket-exit-queries.js';

/**
 * Fan-out eligibility (S4-13) — who copies a signal, and a stable code for
 * everyone who does not. Pure; the caller fetches, this decides.
 */
export * from './fanout-eligibility.js';
export * from './package13-fanout-delivery.js';

/**
 * Master membership cap (S4-M43/S4-M44). Separate from `master-capacity.js`: that
 * one bounds a single signal's cohort by price impact, this one bounds how many
 * members a master may have at all.
 */
export * from './master-membership.js';

/**
 * Fan-out candidate enumeration (S4-13's fetch half). Fetches only; every
 * decision lives in `fanout-eligibility.js`.
 */
export * from './fanout-candidates.js';

/**
 * Which Polymarket markets the book feed subscribes to (S4-M38). Read plus a
 * pure decider; the eviction rule lives in `selectPolymarketBookSubscriptions`.
 */
export * from './polymarket-book-subscriptions.js';
export * from './billing.js';
export * from './admin-portfolio.js';
export * from './scoring-queries.js';
export * from './polymarket-perps.js';
