import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isIP } from 'node:net';

export interface Package28LimiterConfig {
  readonly max: number;
  readonly authIpMax: number;
  readonly authAccountMax: number;
  readonly walletIpMax: number;
  readonly distributedChallengeMax: number;
  readonly trustedProxy: string | null;
}

function bounded(env: Record<string, string | undefined>, name: string, fallback: number, cap: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > cap) {
    throw new Error(`${name} must be an integer between 1 and ${cap}`);
  }
  return Number(raw);
}

export function loadPackage28LimiterConfig(env: Record<string, string | undefined>): Package28LimiterConfig {
  const proxy = env.RATE_LIMIT_TRUSTED_PROXY;
  if (proxy !== undefined && (!isIP(proxy) || proxy === '0.0.0.0' || proxy === '::')) {
    throw new Error('RATE_LIMIT_TRUSTED_PROXY must be one exact non-wildcard IP address');
  }
  return Object.freeze({
    max: bounded(env, 'RATE_LIMIT_MAX', 300, 10000),
    authIpMax: bounded(env, 'AUTH_RATE_LIMIT_MAX', 10, 1000),
    authAccountMax: bounded(env, 'AUTH_ACCOUNT_RATE_LIMIT_MAX', 10, 1000),
    walletIpMax: bounded(env, 'AUTH_WALLET_RATE_LIMIT_MAX', 30, 1000),
    distributedChallengeMax: bounded(env, 'AUTH_DISTRIBUTED_CHALLENGE_MAX', 25, 10000),
    trustedProxy: proxy ?? null
  });
}

// The API imports this module first: reject invalid limiter settings before
// later static dependencies (notably @swat/db) construct runtime clients.
loadPackage28LimiterConfig(process.env);

export function package28TrustProxy(config: Package28LimiterConfig): false | ((address: string, hop: number) => boolean) {
  if (config.trustedProxy === null) return false;
  return (address, hop) => hop === 0 && address === config.trustedProxy;
}

function credentialEndpoint(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0];
  return path?.startsWith('/v1/auth/') === true
    && path !== '/v1/auth/me'
    && path !== '/v1/auth/logout'
    && path !== '/v1/auth/logout-all'
    && !path.startsWith('/v1/auth/wallet');
}

function walletEndpoint(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0];
  return path?.startsWith('/v1/auth/wallet') === true;
}

function normalizedAccount(request: FastifyRequest): string | null {
  const body = request.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const email = (body as { email?: unknown }).email;
  if (typeof email !== 'string' || email.length > 320) return null;
  const trimmed = email.trim().toLowerCase();
  if (!trimmed) return null;
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') {
    const plus = local.indexOf('+');
    if (plus >= 0) local = local.slice(0, plus);
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

function extractTurnstileToken(request: FastifyRequest): string | null {
  const header = request.headers['x-turnstile-token'];
  if (typeof header === 'string' && header.trim().length > 0 && header.length <= 4096) {
    return header.trim();
  }
  const body = request.body;
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const token = (body as { turnstileToken?: unknown }).turnstileToken;
    if (typeof token === 'string' && token.trim().length > 0 && token.length <= 4096) {
      return token.trim();
    }
  }
  return null;
}

async function verifyTurnstileChallenge(token: string, remoteIp: string, secretKey: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret: secretKey,
        response: token,
        remoteip: remoteIp
      }).toString(),
      signal: controller.signal
    });
    if (!response.ok) return false;
    const payload = (await response.json()) as { success?: unknown };
    return payload?.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export interface RegisterLimiterOptions {
  readonly env?: Record<string, string | undefined>;
}

export async function registerPackage28Limiters(
  app: FastifyInstance,
  config: Package28LimiterConfig,
  options?: RegisterLimiterOptions
): Promise<void> {
  const env = options?.env ?? process.env;
  const workerRaw = Number(env.API_WORKERS ?? '1');
  const clustered = Number.isFinite(workerRaw) && workerRaw > 1;
  const useRedis = clustered || env.RATE_LIMIT_USE_REDIS === 'true';

  // Automatic distributed Redis rate limiting when clustered (API_WORKERS > 1) or
  // explicitly enabled via RATE_LIMIT_USE_REDIS=true. Prefer isolated RATE_LIMIT_REDIS_URL
  // (allkeys-lru + strict key TTLs) over shared REDIS_URL so key floods cannot evict sessions.
  let limiterRedis: { quit(): Promise<unknown> } | undefined;
  if (useRedis) {
    const redisUrl = env.RATE_LIMIT_REDIS_URL || env.REDIS_URL;
    if (!redisUrl) {
      throw new Error('RATE_LIMIT_REDIS_URL or REDIS_URL is required when API_WORKERS > 1 or RATE_LIMIT_USE_REDIS=true');
    }
    const { Redis } = await import('ioredis');
    const client = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      connectTimeout: 3000,
      lazyConnect: true
    });
    try {
      await client.connect();
      await client.ping();
    } catch (error) {
      await client.quit().catch(() => undefined);
      throw new Error(
        `[limiter] Unable to connect to rate-limit Redis: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    limiterRedis = client;
    app.addHook('onClose', async () => {
      await client.quit().catch(() => undefined);
    });
  }

  // Register once, then use independent child stores. rateLimit() handlers share a
  // per-request "already ran" symbol; createRateLimit() does not skip later phases.
  await app.register(rateLimit, {
    global: false,
    skipOnError: false,
    cache: 10000,
    ...(limiterRedis ? { redis: limiterRedis, nameSpace: 'swat:rl:' } : {})
  });
  const globalIp = app.createRateLimit({ max: config.max, timeWindow: 60000, keyGenerator: request => request.ip });
  const authIp = app.createRateLimit({ max: config.authIpMax, timeWindow: 900000, keyGenerator: request => request.ip });
  const walletIp = app.createRateLimit({ max: config.walletIpMax, timeWindow: 60000, keyGenerator: request => request.ip });
  const ipAccount = app.createRateLimit({
    max: config.authAccountMax,
    timeWindow: 900000,
    keyGenerator: request => {
      const account = normalizedAccount(request);
      return account ? `${request.ip}:${account}` : '';
    }
  });
  const distributedAccount = app.createRateLimit({
    max: config.distributedChallengeMax,
    timeWindow: 900000,
    keyGenerator: request => normalizedAccount(request) ?? ''
  });

  async function enforce(request: FastifyRequest, reply: FastifyReply, limiter: typeof globalIp) {
    const result = await limiter(request);
    if (!result.isAllowed && result.isExceeded) {
      reply.header('Retry-After', result.ttlInSeconds);
      await reply.code(429).send({ statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded' });
    }
  }

  app.addHook('onRequest', async (request, reply) => {
    await enforce(request, reply, globalIp);
    if (!reply.sent && walletEndpoint(request)) await enforce(request, reply, walletIp);
    if (!reply.sent && credentialEndpoint(request)) await enforce(request, reply, authIp);
  });

  app.addHook('preValidation', async (request, reply) => {
    if (!credentialEndpoint(request)) return;
    const account = normalizedAccount(request);
    if (account === null) return;

    await enforce(request, reply, ipAccount);
    if (reply.sent) return;

    const distributedResult = await distributedAccount(request);
    if (!distributedResult.isAllowed && distributedResult.isExceeded) {
      const turnstileSecret = env.TURNSTILE_SECRET_KEY;
      const challengeToken = extractTurnstileToken(request);
      if (turnstileSecret && challengeToken) {
        const solved = await verifyTurnstileChallenge(challengeToken, request.ip, turnstileSecret);
        if (solved) return;
      }
      const backoffSeconds = Math.min(900, Math.max(distributedResult.ttlInSeconds, 30));
      reply.header('Retry-After', backoffSeconds);
      await reply.code(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        code: 'challenge_required',
        challengeRequired: true,
        message: 'Additional verification required before continuing'
      });
    }
  });
}
