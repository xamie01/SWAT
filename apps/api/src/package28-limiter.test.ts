import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { loadPackage28LimiterConfig, package28TrustProxy, registerPackage28Limiters } from './package28-limiter.js';

async function server(env: Record<string, string> = {}) {
  const config = loadPackage28LimiterConfig({
    RATE_LIMIT_MAX: '100',
    AUTH_RATE_LIMIT_MAX: '10',
    AUTH_ACCOUNT_RATE_LIMIT_MAX: '2',
    AUTH_DISTRIBUTED_CHALLENGE_MAX: '5',
    AUTH_WALLET_RATE_LIMIT_MAX: '3',
    ...env
  });
  const app = Fastify({ trustProxy: package28TrustProxy(config) });
  await registerPackage28Limiters(app, config, { env: { ...env } });
  app.post('/v1/auth/login', async request => ({ email: (request.body as { email: string })?.email }));
  app.post('/v1/auth/signup', async () => ({ ok: true }));
  app.post('/v1/auth/logout', async () => ({ ok: true }));
  app.get('/v1/auth/me', async () => ({ ok: true }));
  app.post('/v1/auth/wallet/nonce', async () => ({ ok: true }));
  return app;
}

describe('package28 limiter', () => {
  it('wires validated config and one limiter registration before construction/auth without executing the entrypoint', () => {
    const source = ts.createSourceFile('index.ts', readFileSync(new URL('./index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const constructions: ts.NewExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) calls.push(node);
      if (ts.isNewExpression(node)) constructions.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    const named = (name: string) => calls.filter(call => ts.isIdentifier(call.expression) && call.expression.text === name);
    const imports = source.statements.filter(ts.isImportDeclaration);
    expect(imports[0]?.moduleSpecifier.getText(source)).toBe("'./package28-limiter.js'");
    const imported = imports[0]?.importClause?.namedBindings;
    expect(imported && ts.isNamedImports(imported) ? imported.elements.map(element => element.name.text).sort() : []).toEqual([
      'loadPackage28LimiterConfig', 'package28TrustProxy', 'registerPackage28Limiters'
    ]);
    expect(imports.some(declaration => declaration.moduleSpecifier.getText(source) === "'@fastify/rate-limit'")).toBe(false);
    expect(named('loadPackage28LimiterConfig')).toHaveLength(1);
    const configCall = named('loadPackage28LimiterConfig')[0]!;
    expect(configCall.arguments.map(argument => argument.getText(source))).toEqual(['process.env']);
    expect(ts.isVariableDeclaration(configCall.parent)).toBe(true);
    const declaration = configCall.parent as ts.VariableDeclaration;
    expect(declaration.name.getText(source)).toBe('limiterConfig');
    expect(ts.isVariableDeclarationList(declaration.parent) && ts.isVariableStatement(declaration.parent.parent)).toBe(true);
    expect(named('Fastify')).toHaveLength(1);
    const constructor = named('Fastify')[0]!;
    expect(configCall.getStart(source)).toBeLessThan(constructor.getStart(source));
    const options = constructor.arguments[0]!;
    expect(ts.isObjectLiteralExpression(options)).toBe(true);
    const trustProxy = (options as ts.ObjectLiteralExpression).properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(source) === 'trustProxy') as ts.PropertyAssignment | undefined;
    expect(trustProxy?.initializer.getText(source)).toBe('package28TrustProxy(limiterConfig)');
    expect(named('registerPackage28Limiters')).toHaveLength(1);
    const registration = named('registerPackage28Limiters')[0]!;
    expect(registration.arguments.map(argument => argument.getText(source))).toEqual(['app', 'limiterConfig']);
    expect(ts.isAwaitExpression(registration.parent) && ts.isExpressionStatement(registration.parent.parent) && ts.isSourceFile(registration.parent.parent.parent)).toBe(true);
    expect(named('registerAuth')).toHaveLength(1);
    expect(registration.getStart(source)).toBeLessThan(named('registerAuth')[0]!.getStart(source));
    for (const effect of [...constructions, ...calls.filter(call => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'listen')]) {
      expect(configCall.getStart(source)).toBeLessThan(effect.getStart(source));
    }
    expect(calls.filter(call => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'register' && call.arguments[0]?.getText(source) === 'rateLimit')).toHaveLength(0);
    const authRoutes = named('registerAuthRoutes');
    expect(authRoutes).toHaveLength(1);
    expect(authRoutes[0]!.arguments[0]!.getText(source)).toBe('scope');
    expect(registration.getStart(source)).toBeLessThan(authRoutes[0]!.getStart(source));
    const authRuntime=named('loadExternalAuthRuntime');
    expect(authRuntime).toHaveLength(1);
    expect(authRuntime[0]!.arguments[0]!.getText(source)).toBe('process.env.SWAT_API_AUTH_COMPOSITION_MODULE');
    expect(authRuntime[0]!.getStart(source)).toBeLessThan(constructor.getStart(source));
    const authOptions=named('registerAuth')[0]!.arguments[1]!.getText(source);
    expect(authOptions).toContain('resolveSession: authStore.resolveSession');
    expect(authRoutes[0]!.arguments[1]!.getText(source)).toContain('store: authStore');
  });
  it('validates environment in the first-imported limiter before eager database dependencies can evaluate', () => {
    const source = ts.createSourceFile('package28-limiter.ts', readFileSync(new URL('./package28-limiter.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const preflight = source.statements.filter(ts.isExpressionStatement).filter(statement =>
      ts.isCallExpression(statement.expression) && statement.expression.expression.getText(source) === 'loadPackage28LimiterConfig');
    expect(preflight).toHaveLength(1);
    expect((preflight[0]!.expression as ts.CallExpression).arguments.map(argument => argument.getText(source))).toEqual(['process.env']);
    expect(source.statements.filter(ts.isImportDeclaration).map(declaration => declaration.moduleSpecifier.getText(source))).toEqual([
      "'@fastify/rate-limit'", "'fastify'", "'node:net'"
    ]);
  });
  it.each(['RATE_LIMIT_MAX', 'AUTH_RATE_LIMIT_MAX', 'AUTH_ACCOUNT_RATE_LIMIT_MAX'])('refuses malformed/beyond-bound %s before any Fastify construction', name => {
    const malformed = ['', '0', '-1', 'NaN', 'Infinity', '1.5', '1e2', '0x10', ' 10 ', '01', '+1', '9007199254740992', name === 'RATE_LIMIT_MAX' ? '10001' : '1001'];
    let constructed = false;
    for (const raw of malformed) {
      expect(() => {
        const config = loadPackage28LimiterConfig({ [name]: raw });
        constructed = true;
        return Fastify({ trustProxy: package28TrustProxy(config) });
      }).toThrow(`${name} must be an integer between 1 and ${name === 'RATE_LIMIT_MAX' ? 10000 : 1000}`);
      expect(constructed).toBe(false);
    }
  });
  it.each([
    [{}, { max: 300, authIpMax: 10, authAccountMax: 10, walletIpMax: 30, distributedChallengeMax: 25, trustedProxy: null }],
    [
      { RATE_LIMIT_MAX: '1', AUTH_RATE_LIMIT_MAX: '1', AUTH_ACCOUNT_RATE_LIMIT_MAX: '1', AUTH_WALLET_RATE_LIMIT_MAX: '1', AUTH_DISTRIBUTED_CHALLENGE_MAX: '1' },
      { max: 1, authIpMax: 1, authAccountMax: 1, walletIpMax: 1, distributedChallengeMax: 1, trustedProxy: null }
    ],
    [
      { RATE_LIMIT_MAX: '10000', AUTH_RATE_LIMIT_MAX: '1000', AUTH_ACCOUNT_RATE_LIMIT_MAX: '1000', AUTH_WALLET_RATE_LIMIT_MAX: '1000', AUTH_DISTRIBUTED_CHALLENGE_MAX: '10000' },
      { max: 10000, authIpMax: 1000, authAccountMax: 1000, walletIpMax: 1000, distributedChallengeMax: 10000, trustedProxy: null }
    ]
  ] as const)('loads immutable defaults and inclusive bounds for %j', (env, expected) => {
    const config = loadPackage28LimiterConfig(env);
    expect(config).toEqual(expected);
    expect(Object.isFrozen(config)).toBe(true);
  });
  it('rejects broad proxy authority and trusts only configured immediate peer', () => {
    for (const raw of ['', 'true', '*', '127.0.0.0/8', '0.0.0.0', '::', 'localhost', '127.0.0.1,192.0.2.1', ' 127.0.0.1 ']) {
      expect(() => loadPackage28LimiterConfig({ RATE_LIMIT_TRUSTED_PROXY: raw })).toThrow();
    }
    expect(package28TrustProxy(loadPackage28LimiterConfig({}))).toBe(false);
    const trusted = package28TrustProxy(loadPackage28LimiterConfig({ RATE_LIMIT_TRUSTED_PROXY: '127.0.0.1' }));
    if (trusted === false) throw new Error('missing trust predicate');
    expect(trusted('127.0.0.1', 0)).toBe(true);
    expect(trusted('127.0.0.1', 1)).toBe(false);
    expect(trusted('198.51.100.9', 0)).toBe(false);
    expect(trusted('127.0.0.1', -1)).toBe(false);
    const ipv6 = package28TrustProxy(loadPackage28LimiterConfig({ RATE_LIMIT_TRUSTED_PROXY: '2001:db8::1' }));
    if (ipv6 === false) throw new Error('missing IPv6 trust predicate');
    expect(ipv6('2001:db8::1', 0)).toBe(true);
    expect(ipv6('2001:db8::1', 1)).toBe(false);
    expect(ipv6('2001:db8::2', 0)).toBe(false);
  });
  it('keys fast account lockout by (ip, canonical email) without locking out other IPs, and triggers distributed challenge at threshold', async () => {
    const app = await server({ AUTH_RATE_LIMIT_MAX: '50', AUTH_ACCOUNT_RATE_LIMIT_MAX: '2', AUTH_DISTRIBUTED_CHALLENGE_MAX: '3' });
    try {
      // Attacker IP hits fast 2-attempt block on (192.0.2.1, canonical gmail).
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: ' User.Name+tag@googlemail.com ' }, remoteAddress: '192.0.2.1' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'username@gmail.com' }, remoteAddress: '192.0.2.1' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'username@gmail.com' }, remoteAddress: '192.0.2.1' })).statusCode).toBe(429);

      // Legitimate user on another IP is NOT locked out after attacker's 2 failures.
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'username@gmail.com' }, remoteAddress: '192.0.2.2' })).statusCode).toBe(200);

      // Crossing the distributed threshold triggers step-up challenge_required rather than silent outage.
      const challenged = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'username@gmail.com' }, remoteAddress: '192.0.2.3' });
      expect(challenged.statusCode).toBe(429);
      expect(challenged.json().code).toBe('challenge_required');
    } finally { await app.close(); }
  });
  it('early IP bucket cannot be evaded with account/header variations or malformed JSON', async () => {
    const app = await server({ AUTH_RATE_LIMIT_MAX: '2' });
    try {
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login?a=1', headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1' }, payload: '{' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/signup?a=2', headers: { 'x-forwarded-for': '192.0.2.2' }, payload: { email: 'a@example.test' } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login?a=3', headers: { 'x-forwarded-for': '192.0.2.3' }, payload: { email: 'b@example.test' } })).statusCode).toBe(429);
    } finally { await app.close(); }
  });
  it('trusted shared ingress separates clients but ignores forged leftmost forwarded chains', async () => {
    const app = await server({ RATE_LIMIT_TRUSTED_PROXY: '127.0.0.1', AUTH_RATE_LIMIT_MAX: '2' });
    try {
      const send = (forwarded: string, email: string) => app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': forwarded }, payload: { email } });
      expect((await send('192.0.2.1', 'a@example.test')).statusCode).toBe(200);
      expect((await send('192.0.2.2', 'b@example.test')).statusCode).toBe(200);
      expect((await send('198.51.100.1, 192.0.2.1', 'c@example.test')).statusCode).toBe(200);
      expect((await send('198.51.100.2, 192.0.2.1', 'd@example.test')).statusCode).toBe(429);
    } finally { await app.close(); }
  });
  it('rejects credential floods before a later auth hook in an inert child route scope', async () => {
    const config = loadPackage28LimiterConfig({ RATE_LIMIT_MAX: '100', AUTH_RATE_LIMIT_MAX: '1', AUTH_ACCOUNT_RATE_LIMIT_MAX: '10' });
    const app = Fastify({ trustProxy: package28TrustProxy(config) });
    let authCalls = 0;
    await registerPackage28Limiters(app, config, { env: {} });
    app.addHook('onRequest', async () => { authCalls++; });
    await app.register(async scope => {
      scope.post('/v1/auth/login', async () => ({ ok: true }));
      scope.post('/v1/auth/signup', async () => ({ ok: true }));
    });
    try {
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login?first=1', payload: { email: 'first@example.test' } })).statusCode).toBe(200);
      const rejected = await app.inject({ method: 'POST', url: '/v1/auth/signup?second=1', payload: { email: 'second@example.test' } });
      expect(rejected.statusCode).toBe(429);
      expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
      expect(authCalls).toBe(1);
    } finally { await app.close(); }
  });
  it('ignores forwarded headers from an untrusted peer even with an exact trusted ingress configured', async () => {
    const app = await server({ RATE_LIMIT_TRUSTED_PROXY: '127.0.0.1', AUTH_RATE_LIMIT_MAX: '1' });
    try {
      const send = (forwarded: string, email: string) => app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: '192.0.2.10', headers: { 'x-forwarded-for': forwarded }, payload: { email } });
      expect((await send('198.51.100.1', 'first@example.test')).statusCode).toBe(200);
      expect((await send('198.51.100.2', 'second@example.test')).statusCode).toBe(429);
    } finally { await app.close(); }
  });
  it('separates /v1/auth/logout from login brute-force budget and applies dedicated /v1/auth/wallet/* limit', async () => {
    const app = await server({ RATE_LIMIT_MAX: '50', AUTH_RATE_LIMIT_MAX: '1', AUTH_WALLET_RATE_LIMIT_MAX: '2' });
    try {
      expect((await app.inject({ method: 'POST', url: '/v1/auth/logout', payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/logout', payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'a@example.test' } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'b@example.test' } })).statusCode).toBe(429);
      // Wallet endpoints use dedicated wallet bucket (2/min) rather than global 50/min or login 1/15m.
      expect((await app.inject({ method: 'POST', url: '/v1/auth/wallet/nonce', payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/wallet/nonce', payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/auth/wallet/nonce', payload: {} })).statusCode).toBe(429);
    } finally { await app.close(); }
  });
  it('fails startup fast when clustered (API_WORKERS > 1) without Redis URL and supports isolated RATE_LIMIT_REDIS_URL', async () => {
    const config = loadPackage28LimiterConfig({});
    const app = Fastify();
    await expect(registerPackage28Limiters(app, config, { env: { API_WORKERS: '2' } })).rejects.toThrow(
      'RATE_LIMIT_REDIS_URL or REDIS_URL is required when API_WORKERS > 1 or RATE_LIMIT_USE_REDIS=true'
    );
    await app.close();
    const source = readFileSync(new URL('./package28-limiter.ts', import.meta.url), 'utf8');
    expect(source).toContain('env.RATE_LIMIT_REDIS_URL || env.REDIS_URL');
    expect(source).toContain("await import('ioredis')");
    expect(source).toContain('skipOnError: false');
  });
});
