import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadLpLimiterConfig, lpTrustProxy, registerLpLimiters } from './limiter.js';

describe('LP limiter', () => {
  it('enforces global IP and tighter mutating rate limits with fail-closed Redis check in production', async () => {
    const config = loadLpLimiterConfig({ LP_RATE_LIMIT_MAX: '5', LP_WRITE_RATE_LIMIT_MAX: '2' });
    const app = Fastify({ trustProxy: lpTrustProxy(config) });
    await registerLpLimiters(app, config, { env: {} });
    app.get('/v1/lp/discover', async () => ({ pools: [] }));
    app.post('/v1/lp/copy/subscribe', async () => ({ ok: true }));

    try {
      expect((await app.inject({ method: 'POST', url: '/v1/lp/copy/subscribe', remoteAddress: '192.0.2.1' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/lp/copy/subscribe', remoteAddress: '192.0.2.1' })).statusCode).toBe(200);
      const blockedWrite = await app.inject({ method: 'POST', url: '/v1/lp/copy/subscribe', remoteAddress: '192.0.2.1' });
      expect(blockedWrite.statusCode).toBe(429);
      expect(Number(blockedWrite.headers['retry-after'])).toBeGreaterThan(0);

      expect((await app.inject({ method: 'GET', url: '/v1/lp/discover', remoteAddress: '192.0.2.1' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }

    const prodApp = Fastify();
    await expect(
      registerLpLimiters(prodApp, loadLpLimiterConfig({}), { env: { NODE_ENV: 'production' } })
    ).rejects.toThrow('RATE_LIMIT_REDIS_URL or REDIS_URL');
    await prodApp.close();
  });
});
