import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EmailAlreadyRegisteredError, type OwnedAuthStore } from '@swat/db/dist/auth-owned.js';
import { Argon2OverloadedError } from '@swat/db/dist/credentials.js';
import { registerAuth, requireVerifiedEmail } from './plugin.js';
import { registerAuthRoutes, type AuthIdentityService } from './routes.js';

function createHarness() {
  const sentEmails: Array<{ to: string; subject: string; text?: string }> = [];
  const store: OwnedAuthStore = {
    signup: vi.fn(async (input) => ({
      kind: 'issued' as const,
      user: {
        id: '11111111-1111-4111-8111-111111111111',
        email: input.email,
        displayName: input.displayName ?? null,
        role: 'user' as const,
        tier: 'free' as const,
        tierExpiresAt: null,
        status: 'active' as const,
        createdAt: new Date('2026-01-01'),
        emailVerifiedAt: null
      },
      session: { token: 'sess-new', expiresAt: new Date('2030-01-01') }
    })),
    login: vi.fn(async (email) => ({
      kind: 'issued' as const,
      user: {
        id: '11111111-1111-4111-8111-111111111111',
        email,
        displayName: null,
        role: 'user' as const,
        tier: 'free' as const,
        tierExpiresAt: null,
        status: 'active' as const,
        createdAt: new Date('2026-01-01'),
        emailVerifiedAt: null
      },
      session: { token: 'sess-login', expiresAt: new Date('2030-01-01') }
    })),
    resolveSession: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
    changePassword: vi.fn(),
    profile: vi.fn(),
    linkWallet: vi.fn(),
    unlinkWallet: vi.fn(),
    walletLogin: vi.fn(),
    walletFailure: vi.fn()
  };

  const identity: AuthIdentityService = {
    findByCanonical: vi.fn(async () => null),
    getVerificationTimestamp: vi.fn(async () => null),
    issueVerification: vi.fn(async () => ({
      token: 'verif-token-1234567890abcdef',
      expiresAt: new Date('2030-01-02')
    })),
    verifyEmail: vi.fn(async (token) =>
      token === 'verif-token-1234567890abcdef'
        ? { verified: true, userId: '11111111-1111-4111-8111-111111111111' }
        : { verified: false, userId: null }
    ),
    issuePasswordReset: vi.fn(async ({ canonicalOrRawEmail }) =>
      canonicalOrRawEmail === 'verified@example.test'
        ? {
            eligible: true,
            userId: '22222222-2222-4222-8222-222222222222',
            email: 'verified@example.test',
            token: 'reset-token-1234567890abcdef',
            expiresAt: new Date('2030-01-02')
          }
        : { eligible: false, userId: null, email: null, token: null, expiresAt: null }
    ),
    resetPassword: vi.fn(async ({ token }) =>
      token === 'reset-token-1234567890abcdef'
        ? { succeeded: true, userId: '22222222-2222-4222-8222-222222222222' }
        : { succeeded: false, userId: null }
    ),
    burnDummyTiming: vi.fn(async () => false)
  };

  const sessionCache = {
    invalidateToken: vi.fn(async () => {}),
    invalidateUser: vi.fn(async () => {})
  };

  return { sentEmails, store, identity, sessionCache };
}

describe('Phase 3 auth security & anti-enumeration', () => {
  it('returns uniform 202 Accepted on signup for new and existing Gmail-canonical addresses and strips BiDi displayName', async () => {
    const h = createHarness();
    const app = Fastify();
    await app.register(cookie);
    await registerAuth(app, {
      resolveSession: h.store.resolveSession,
      isProduction: false,
      legacyKeyHash: createHash('sha256').update('k').digest(),
      consumeSseTicket: async () => false
    });
    await registerAuthRoutes(app, {
      store: h.store,
      redis: { set: vi.fn(), getdel: vi.fn() },
      sessionCache: h.sessionCache,
      identity: h.identity,
      sendEmail: async (msg) => { h.sentEmails.push(msg); },
      appUrl: 'https://app.example.test',
      isProduction: true,
      domain: 'app.example.test',
      uri: 'https://app.example.test'
    });

    try {
      // Homoglyph email is rejected before canonicalization.
      const homoglyph = await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'alice@g\u043Eogle.com', password: 'StrongPassword123!' }
      });
      expect(homoglyph.statusCode).toBe(400);

      // Fresh signup returns 202 without enumeration cookies and sanitizes BiDi displayName.
      const fresh = await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'New.User+tag@googlemail.com', password: 'StrongPassword123!', displayName: 'Alice\u202EAdmin\u200B' }
      });
      expect(fresh.statusCode).toBe(202);
      expect(fresh.headers['set-cookie']).toBeUndefined();
      expect(h.store.signup).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'new.user+tag@googlemail.com', displayName: 'AliceAdmin' }),
        expect.any(Object)
      );
      expect(h.identity.issueVerification).toHaveBeenCalledWith(
        expect.objectContaining({ canonicalEmail: 'newuser@gmail.com' })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(h.sentEmails.some((m) => m.text?.includes('https://app.example.test/verify-email?token='))).toBe(true);

      // Existing canonical Gmail alias gets identical 202 body/headers + async advisory email + equal Argon2 burn.
      vi.mocked(h.identity.findByCanonical).mockResolvedValueOnce({
        userId: 'existing-id',
        rawEmail: 'new.user@gmail.com',
        canonicalEmail: 'newuser@gmail.com',
        emailVerifiedAt: new Date('2026-01-01')
      });
      const duplicate = await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'newuser@gmail.com', password: 'StrongPassword123!' }
      });
      expect(duplicate.statusCode).toBe(202);
      expect(duplicate.json()).toEqual(fresh.json());
      expect(duplicate.headers['set-cookie']).toBeUndefined();
      expect(h.identity.burnDummyTiming).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 10));
      expect(h.sentEmails.some((m) => m.text?.includes('Someone attempted to sign up with this email'))).toBe(true);

      // Racing unique violation inside store.signup also collapses cleanly to 202.
      vi.mocked(h.store.signup).mockRejectedValueOnce(new EmailAlreadyRegisteredError());
      const raced = await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'race@example.test', password: 'StrongPassword123!' }
      });
      expect(raced.statusCode).toBe(202);
      expect(raced.json()).toEqual(fresh.json());
    } finally {
      await app.close();
    }
  });

  it('allows unverified login into read-only sandbox, blocks protected actions, and unlocks on verification + handles forgot/reset cleanly', async () => {
    const h = createHarness();
    const app = Fastify();
    await app.register(cookie);
    vi.mocked(h.store.resolveSession).mockResolvedValue({
      sessionId: 'sess-unverified',
      user: {
        id: '11111111-1111-4111-8111-111111111111',
        email: 'unverified@example.test',
        displayName: null,
        role: 'user',
        tier: 'free',
        tierExpiresAt: null,
        status: 'active',
        createdAt: new Date('2026-01-01'),
        emailVerifiedAt: null
      }
    });
    await registerAuth(app, {
      resolveSession: h.store.resolveSession,
      isProduction: false,
      legacyKeyHash: createHash('sha256').update('k').digest(),
      consumeSseTicket: async () => false
    });
    await registerAuthRoutes(app, {
      store: h.store,
      redis: { set: vi.fn(), getdel: vi.fn() },
      sessionCache: h.sessionCache,
      identity: h.identity,
      sendEmail: async (msg) => { h.sentEmails.push(msg); },
      appUrl: 'https://app.example.test',
      isProduction: false,
      domain: 'localhost:3000',
      uri: 'http://localhost:3000'
    });
    app.post('/v1/me/protected-mutation', async (req, reply) => {
      const scope = requireVerifiedEmail(req, reply);
      if (!scope) return;
      return { ok: true };
    });

    try {
      // Unverified login succeeds with emailVerified: false.
      const loggedIn = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: 'unverified@example.test', password: 'StrongPassword123!' }
      });
      expect(loggedIn.statusCode).toBe(200);
      expect(loggedIn.json().user.emailVerified).toBe(false);

      // Unverified session is hard-blocked on protected actions.
      const blocked = await app.inject({
        method: 'POST',
        url: '/v1/me/protected-mutation',
        headers: {
          cookie: 'swat_session=sess-unverified; swat_csrf=tok',
          'x-csrf-token': 'tok'
        },
        payload: {}
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().code).toBe('email_verification_required');

      // Verify-email consumes token and invalidates user's cached sessions.
      const verified = await app.inject({
        method: 'POST',
        url: '/v1/auth/verify-email',
        payload: { token: 'verif-token-1234567890abcdef' }
      });
      expect(verified.statusCode).toBe(200);
      expect(h.sessionCache.invalidateUser).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');

      // Forgot-password returns identical 202 for non-existent, unverified, and verified emails; ONLY verified gets email.
      const fUnknown = await app.inject({ method: 'POST', url: '/v1/auth/forgot-password', payload: { email: 'nobody@example.test' } });
      const fVerified = await app.inject({ method: 'POST', url: '/v1/auth/forgot-password', payload: { email: 'verified@example.test' } });
      expect(fUnknown.statusCode).toBe(202);
      expect(fVerified.statusCode).toBe(202);
      expect(fUnknown.json()).toEqual(fVerified.json());
      await new Promise((r) => setTimeout(r, 10));
      const resetMail = h.sentEmails.filter((m) => m.subject.includes('Password Reset'));
      expect(resetMail).toHaveLength(1);
      expect(resetMail[0]!.to).toBe('verified@example.test');

      // Reset password consumes token and invalidates sessions.
      const badReset = await app.inject({
        method: 'POST',
        url: '/v1/auth/reset-password',
        payload: { token: 'invalid-token-1234567890', password: 'NewStrongPassword123!' }
      });
      expect(badReset.statusCode).toBe(400);

      const goodReset = await app.inject({
        method: 'POST',
        url: '/v1/auth/reset-password',
        payload: { token: 'reset-token-1234567890abcdef', password: 'NewStrongPassword123!' }
      });
      expect(goodReset.statusCode).toBe(200);
      expect(h.sessionCache.invalidateUser).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222');

      // Argon2 overload returns clean 503 with Retry-After.
      vi.mocked(h.store.login).mockRejectedValueOnce(new Argon2OverloadedError());
      const busy = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: 'verified@example.test', password: 'StrongPassword123!' }
      });
      expect(busy.statusCode).toBe(503);
      expect(busy.headers['retry-after']).toBe('2');
    } finally {
      await app.close();
    }
  });
});
