import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isIP } from 'node:net';

export interface LpLimiterConfig {
  readonly max: number;
  readonly writeMax: number;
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

export function loadLpLimiterConfig(env: Record<string, string | undefined>): LpLimiterConfig {
  const proxy = env.RATE_LIMIT_TRUSTED_PROXY;
  if (proxy !== undefined && (!isIP(proxy) || proxy === '0.0.0.0' || proxy === '::')) {
    throw new Error('RATE_LIMIT_TRUSTED_PROXY must be one exact non-wildcard IP address');
  }
  return Object.freeze({
    max: bounded(env, 'LP_RATE_LIMIT_MAX', 300, 10000),
    writeMax: bounded(env, 'LP_WRITE_RATE_LIMIT_MAX', 60, 2000),
    trustedProxy: proxy ?? null
  });
}

export function lpTrustProxy(config: LpLimiterConfig): false | ((address: string, hop: number) => boolean) {
  if (config.trustedProxy === null) return false;
  return (address, hop) => hop === 0 && address === config.trustedProxy;
}

export interface RegisterLpLimiterOptions {
  readonly env?: Record<string, string | undefined>;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function registerLpLimiters(
  app: FastifyInstance,
  config: LpLimiterConfig,
  options?: RegisterLpLimiterOptions
): Promise<void> {
  const env = options?.env ?? process.env;
  const redisUrl = env.RATE_LIMIT_REDIS_URL || env.REDIS_URL;
  const requireRedis = env.NODE_ENV === 'production' || env.RATE_LIMIT_USE_REDIS === 'true';

  if (requireRedis && !redisUrl) {
    throw new Error('[lp] RATE_LIMIT_REDIS_URL or REDIS_URL is required for @swat/lp rate limiting in production');
  }

  let limiterRedis: { quit(): Promise<unknown> } | undefined;
  if (redisUrl) {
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
        `[lp] Unable to connect to rate-limit Redis: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    limiterRedis = client;
    app.addHook('onClose', async () => {
      await client.quit().catch(() => undefined);
    });
  }

  await (app.register as any)(rateLimit, {
    global: false,
    skipOnError: false,
    cache: 10000,
    ...(limiterRedis ? { redis: limiterRedis, nameSpace: 'swat:lp:rl:' } : {})
  });

  type RateLimitChecker = (request: FastifyRequest) => Promise<{
    isAllowed: boolean;
    isExceeded: boolean;
    ttlInSeconds: number;
  }>;
  const createRateLimit = (app as unknown as {
    createRateLimit: (opts: {
      max: number;
      timeWindow: number;
      keyGenerator: (request: FastifyRequest) => string;
    }) => RateLimitChecker;
  }).createRateLimit.bind(app);

  const globalIp = createRateLimit({
    max: config.max,
    timeWindow: 60000,
    keyGenerator: (request: FastifyRequest) => request.ip
  });
  const writeIp = createRateLimit({
    max: config.writeMax,
    timeWindow: 60000,
    keyGenerator: (request: FastifyRequest) => {
      const userId = request.principal?.kind === 'user' ? request.principal.user.id : 'anon';
      return `${request.ip}:${userId}`;
    }
  });

  async function enforce(request: FastifyRequest, reply: FastifyReply, limiter: RateLimitChecker) {
    const result = await limiter(request);
    if (!result.isAllowed && result.isExceeded) {
      reply.header('Retry-After', result.ttlInSeconds);
      await reply.code(429).send({ statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded' });
    }
  }

  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'OPTIONS') return;
    await enforce(request, reply, globalIp);
  });

  app.addHook('preHandler', async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method)) return;
    await enforce(request, reply, writeIp);
  });
}
