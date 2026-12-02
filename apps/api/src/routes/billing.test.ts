import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://swat:swat@127.0.0.1:5432/swat_route_tests';
  process.env.TREASURY_SOLANA_ADDRESS ??= 'So11111111111111111111111111111111111111112';
  process.env.TREASURY_POLYGON_ADDRESS ??= '0x1111111111111111111111111111111111111111';
});

import {
  DEFAULT_TREASURY_ADDRESSES,
  registerBillingRoutes,
  type BillingDependencies
} from './billing.js';
import { DuplicatePaymentTransactionError, UnderpaidPaymentError, type UserBillingStatus } from '@swat/db';

const USER_A = '11111111-1111-4111-8111-111111111111';

interface Harness {
  readonly app: FastifyInstance;
  readonly deps: {
    [K in keyof BillingDependencies]: ReturnType<typeof vi.fn>;
  } & BillingDependencies;
}

function billingStatus(overrides: Partial<UserBillingStatus> = {}): UserBillingStatus {
  return {
    tier: 'operator',
    effectiveTier: 'operator',
    tierExpiresAt: new Date('2026-11-29T12:00:00Z'),
    isLifetime: false,
    daysRemaining: 30,
    inGracePeriod: false,
    renewalAlert: false,
    ...overrides
  };
}

const VALID_SOLANA_SIG = '5'.repeat(88);
const VALID_SOLANA_SIG_DUP = '4'.repeat(88);
const VALID_SOLANA_WALLET = 'So11111111111111111111111111111111111111112';
const VALID_POLYGON_HASH = `0x${'1'.repeat(64)}`;

async function harness(overrides: Partial<BillingDependencies> = {}): Promise<Harness> {
  const deps = {
    createPaymentIntent: vi.fn(async (_scope, planId) => ({
      id: 'intent_1',
      userId: USER_A,
      referenceMemo: 'SWAT-1111ABCD',
      planId,
      tier: planId === 'operator_monthly' ? 'operator' : 'ultra',
      expectedAmountUsdc: planId === 'operator_monthly' ? 35 : planId === 'ultra_monthly' ? 150 : 1999,
      status: 'pending' as const,
      expiresAt: new Date('2026-11-02T00:00:00Z'),
      createdAt: new Date('2026-10-31T00:00:00Z')
    })),
    recordCryptoPaymentAndGrantTier: vi.fn(async (input) => ({
      payment: {
        id: 'payment_1',
        userId: USER_A,
        chain: input.chain,
        txHash: input.txHash,
        amountUsdc: input.amountUsdc,
        tier: input.planId === 'operator_monthly' ? 'operator' : 'ultra',
        planId: input.planId,
        durationDays: input.planId === 'lifetime' ? null : 30,
        payerAddress: input.payerAddress ?? null,
        treasuryAddress: input.treasuryAddress,
        memo: input.memo ?? null,
        status: 'confirmed' as const,
        confirmedAt: new Date()
      },
      updatedTier: input.planId === 'operator_monthly' ? 'operator' : 'ultra',
      updatedExpiresAt: input.planId === 'lifetime' ? null : new Date('2026-11-29T12:00:00Z')
    })),
    getUserBillingStatus: vi.fn(async () => billingStatus()),
    listUserCryptoPayments: vi.fn(async () => []),
    runTierDowngradeSweep: vi.fn(async () => ({ downgradedCount: 0, downgradedUserIds: [] })),
    verifyOnChainPayment: vi.fn(async () => ({
      verified: true,
      payerAddress: VALID_SOLANA_WALLET,
      amountUsdc: 35
    })),
    listAuthWallets: vi.fn(async () => [{ address: VALID_SOLANA_WALLET, chainKind: 'solana' }]),
    findPaymentIntentByMemo: vi.fn(async () => ({
      userId: USER_A,
      status: 'pending',
      planId: 'operator_monthly',
      expiresAt: new Date(Date.now() + 60_000)
    })),
    ...overrides
  } as unknown as Harness['deps'];

  const app = Fastify();
  app.decorateRequest('principal', undefined);
  app.addHook('onRequest', async (request) => {
    const userHeader = request.headers['x-test-user'];
    const userId = Array.isArray(userHeader) ? userHeader[0] : userHeader;
    const roleHeader = request.headers['x-test-role'];
    const role = (Array.isArray(roleHeader) ? roleHeader[0] : roleHeader) ?? 'user';

    if (userId) {
      request.principal = {
        kind: 'user',
        sessionId: 'session-test',
        user: {
          id: userId,
          role,
          tier: 'free',
          tierExpiresAt: null,
          status: 'active',
          emailVerifiedAt: new Date('2026-01-01T00:00:00Z')
        }
      } as never;
    }
  });

  await registerBillingRoutes(app, deps);
  return { app, deps };
}

describe('Billing Routes', () => {
  describe('GET /v1/billing/plans', () => {
    it('returns plans and treasury addresses publicly without authentication', async () => {
      const { app } = await harness();
      const res = await app.inject({
        method: 'GET',
        url: '/v1/billing/plans'
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.plans).toBeInstanceOf(Array);
      expect(body.plans.length).toBe(3);
      expect(body.plans.find((p: { id: string }) => p.id === 'operator_monthly')?.priceUsdc).toBe(35);
      expect(body.plans.find((p: { id: string }) => p.id === 'ultra_monthly')?.priceUsdc).toBe(150);
      expect(body.plans.find((p: { id: string }) => p.id === 'lifetime')?.priceUsdc).toBe(1999);
      expect(body.treasuryAddresses).toEqual(DEFAULT_TREASURY_ADDRESSES);
    });
  });

  describe('GET /v1/billing/status', () => {
    it('refuses unauthenticated caller with 401', async () => {
      const { app } = await harness();
      const res = await app.inject({
        method: 'GET',
        url: '/v1/billing/status'
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns user billing status for authenticated caller', async () => {
      const { app, deps } = await harness();
      const res = await app.inject({
        method: 'GET',
        url: '/v1/billing/status',
        headers: { 'x-test-user': USER_A }
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('operator');
      expect(body.effectiveTier).toBe('operator');
      expect(deps.getUserBillingStatus).toHaveBeenCalled();
    });
  });

  describe('POST /v1/billing/crypto/intent', () => {
    it('refuses unauthenticated caller with 401', async () => {
      const { app } = await harness();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/intent',
        payload: { planId: 'operator_monthly' }
      });
      expect(res.statusCode).toBe(401);
    });

    it('creates an intent with memo for valid plan', async () => {
      const { app, deps } = await harness();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/intent',
        headers: { 'x-test-user': USER_A },
        payload: { planId: 'operator_monthly' }
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.intent.referenceMemo).toBe('SWAT-1111ABCD');
      expect(body.intent.expectedAmountUsdc).toBe(35);
      expect(deps.createPaymentIntent).toHaveBeenCalled();
    });

    it('rejects invalid planId with 400', async () => {
      const { app } = await harness();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/intent',
        headers: { 'x-test-user': USER_A },
        payload: { planId: 'super_fake_plan' }
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('POST /v1/billing/crypto/verify', () => {
    it('returns 422 if on-chain verification fails', async () => {
      const { app, deps } = await harness({
        verifyOnChainPayment: vi.fn().mockResolvedValue({
          verified: false,
          payerAddress: null,
          amountUsdc: 0
        })
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'polygon',
          txHash: VALID_POLYGON_HASH,
          planId: 'operator_monthly'
        }
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('Unprocessable Entity');
      expect(deps.recordCryptoPaymentAndGrantTier).not.toHaveBeenCalled();
    });

    it('verifies on-chain payment and upgrades account tier', async () => {
      const { app, deps } = await harness();

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'solana',
          txHash: VALID_SOLANA_SIG,
          planId: 'operator_monthly',
          memo: 'SWAT-1111ABCD'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.tier).toBe('operator');
      expect(body.amountUsdc).toBe(35);
      expect(deps.recordCryptoPaymentAndGrantTier).toHaveBeenCalled();
    });

    it('returns 409 Conflict on duplicate transaction replay', async () => {
      const { app } = await harness({
        recordCryptoPaymentAndGrantTier: vi.fn().mockRejectedValue(
          new DuplicatePaymentTransactionError('solana', VALID_SOLANA_SIG_DUP)
        )
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'solana',
          txHash: VALID_SOLANA_SIG_DUP,
          planId: 'operator_monthly'
        }
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('Conflict');
    });

    it('rejects claim if memo belongs to a different user account', async () => {
      const { app } = await harness({
        findPaymentIntentByMemo: vi.fn().mockResolvedValue({
          userId: 'other-user-uuid',
          status: 'pending',
          planId: 'operator_monthly',
          expiresAt: new Date(Date.now() + 60_000)
        })
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'solana',
          txHash: VALID_SOLANA_SIG,
          planId: 'operator_monthly',
          memo: 'SWAT-OTHER-USER'
        }
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('Forbidden');
    });

    it('normalizes polygon txHash to lowercase to prevent deduplication defeat (API-02)', async () => {
      const recordSpy = vi.fn().mockResolvedValue({
        payment: { id: 'p1', userId: USER_A, chain: 'polygon', txHash: '0xabc123', amountUsdc: 35, tier: 'operator', planId: 'operator_monthly', durationDays: 30, payerAddress: null, treasuryAddress: '0xTreasury', memo: null, status: 'confirmed', confirmedAt: new Date() },
        updatedTier: 'operator',
        updatedExpiresAt: new Date()
      });
      const { app } = await harness({
        recordCryptoPaymentAndGrantTier: recordSpy,
        verifyOnChainPayment: vi.fn().mockResolvedValue({ verified: true, payerAddress: '0xpayer', amountUsdc: 35 }),
        listAuthWallets: vi.fn().mockResolvedValue([{ address: '0xpayer', chainKind: 'evm' }])
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'polygon',
          txHash: '0xABC123DEF45678901234567890ABCDEF1234567890ABCDEF1234567890ABCDEF',
          planId: 'operator_monthly'
        }
      });

      expect(res.statusCode).toBe(200);
      expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
        txHash: '0xabc123def45678901234567890abcdef1234567890abcdef1234567890abcdef'
      }));
    });

    it('rejects un-memoed payment if sender address is not linked to account (API-01 / OWA-03)', async () => {
      const { app, deps } = await harness({
        verifyOnChainPayment: vi.fn().mockResolvedValue({ verified: true, payerAddress: '0xUnlinkedPayer', amountUsdc: 35 }),
        listAuthWallets: vi.fn().mockResolvedValue([{ address: '0xDifferentWallet', chainKind: 'evm' }])
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/billing/crypto/verify',
        headers: { 'x-test-user': USER_A },
        payload: {
          chain: 'polygon',
          txHash: VALID_POLYGON_HASH,
          planId: 'operator_monthly'
        }
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('payment-attribution-unsupported');
      expect(deps.recordCryptoPaymentAndGrantTier).not.toHaveBeenCalled();
    });
  });

  describe('POST /v1/admin/billing/sweep', () => {
    it('refuses non-admin user with 403', async () => {
      const { app } = await harness();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/admin/billing/sweep',
        headers: { 'x-test-user': USER_A, 'x-test-role': 'user' }
      });
      expect(res.statusCode).toBe(403);
    });

    it('admits admin and runs downgrade sweep', async () => {
      const { app, deps } = await harness({
        runTierDowngradeSweep: vi.fn().mockResolvedValue({
          downgradedCount: 2,
          downgradedUserIds: ['u1', 'u2']
        })
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/admin/billing/sweep',
        headers: { 'x-test-user': USER_A, 'x-test-role': 'admin' }
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.downgradedCount).toBe(2);
      expect(deps.runTierDowngradeSweep).toHaveBeenCalled();
    });

    it('fails closed with 503 when treasury address is not configured', async () => {
      const prevSolana = process.env.TREASURY_SOLANA_ADDRESS;
      delete process.env.TREASURY_SOLANA_ADDRESS;
      try {
        const { app } = await harness();
        const res = await app.inject({
          method: 'POST',
          url: '/v1/billing/crypto/verify',
          headers: { 'x-test-user': USER_A },
          payload: {
            chain: 'solana',
            txHash: VALID_SOLANA_SIG,
            planId: 'operator_monthly',
            memo: 'SWAT-1111ABCD'
          }
        });
        expect(res.statusCode).toBe(503);
      } finally {
        if (prevSolana !== undefined) {
          process.env.TREASURY_SOLANA_ADDRESS = prevSolana;
        }
      }
    });
  });
});
