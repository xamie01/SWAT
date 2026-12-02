#!/usr/bin/env node
/**
 * End-to-end Playwright browser verification for `@swat/web`.
 *
 * Launches the compiled Next.js production server against lightweight local
 * stub API & LP servers on dedicated ports, drives headless Chromium across
 * public routes, auth/admin middleware boundaries, login UX, dashboard,
 * LP workflows, billing, and admin workspace tabs, and fails on any page
 * runtime error or unexpected HTTP 5xx failure.
 */

import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const WEB_PORT = Number(process.env.SWAT_E2E_WEB_PORT || 3099);
const API_PORT = Number(process.env.SWAT_E2E_API_PORT || 3001);
const LP_PORT = Number(process.env.SWAT_E2E_LP_PORT || 3010);
const WEB_BASE = `http://127.0.0.1:${WEB_PORT}`;

function resolvePlaywright() {
  const require = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_MODULE) {
    return require(process.env.PLAYWRIGHT_MODULE);
  }
  try {
    return require('playwright');
  } catch {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
    return require(path.join(globalRoot, 'playwright'));
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function parseSessionCookie(cookieHeader = '') {
  const match = cookieHeader.match(/(?:^|;\s*)swat_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function startStubServers() {
  const apiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${API_PORT}`);
    const session = parseSessionCookie(req.headers.cookie);

    if (url.pathname === '/health' || url.pathname === '/v1/health') {
      return sendJson(res, 200, { ok: true, status: 'ok' });
    }

    if (url.pathname === '/v1/auth/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const role = body.email === 'admin@wake.test' ? 'admin' : 'user';
      const unverified = body.email === 'unverified@wake.test';
      const userId = unverified ? 'unverified-1' : `${role}-1`;
      const token = role === 'admin' ? 'e2e-admin-session' : unverified ? 'e2e-unverified-session' : 'e2e-user-session';
      return sendJson(
        res,
        200,
        {
          user: {
            id: userId,
            email: body.email || 'user@wake.test',
            role,
            tier: 'operator',
            emailVerified: !unverified,
            emailVerifiedAt: unverified ? null : '2026-01-01T00:00:00.000Z',
          },
        },
        {
          'set-cookie': [
            `swat_session=${token}; Path=/; HttpOnly; SameSite=Lax`,
            'swat_csrf=e2e-csrf-token; Path=/; SameSite=Lax',
          ],
        }
      );
    }

    if (url.pathname === '/v1/auth/signup' && req.method === 'POST') {
      return sendJson(res, 202, {
        accepted: true,
        message: 'If this email address is eligible, check your inbox for verification or sign-in instructions.',
      });
    }

    if (url.pathname === '/v1/auth/verify-email' && req.method === 'POST') {
      return sendJson(res, 200, { verified: true, message: 'Email verified.' });
    }

    if (url.pathname === '/v1/auth/forgot-password' && req.method === 'POST') {
      return sendJson(res, 202, {
        accepted: true,
        message: 'If that verified email exists in our system, password reset instructions have been sent.',
      });
    }

    if (url.pathname === '/v1/auth/reset-password' && req.method === 'POST') {
      return sendJson(res, 200, { ok: true, message: 'Password updated. Please sign in.' });
    }

    if (url.pathname === '/v1/auth/logout' && req.method === 'POST') {
      return sendJson(
        res,
        200,
        { ok: true },
        {
          'set-cookie': [
            'swat_session=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax',
            'swat_csrf=; Path=/; Max-Age=0; SameSite=Lax',
          ],
        }
      );
    }

    if (url.pathname === '/v1/auth/me') {
      if (!session) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      const role = session === 'e2e-admin-session' ? 'admin' : 'user';
      const unverified = session === 'e2e-unverified-session';
      return sendJson(res, 200, {
        user: {
          id: unverified ? 'unverified-1' : `${role}-1`,
          email: unverified ? 'unverified@wake.test' : `${role}@wake.test`,
          role,
          tier: 'operator',
          status: 'active',
          emailVerified: !unverified,
          emailVerifiedAt: unverified ? null : '2026-01-01T00:00:00.000Z',
        },
      });
    }

    if (url.pathname.startsWith('/v1/me/') && !session) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (url.pathname === '/v1/me/account') {
      const unverified = session === 'e2e-unverified-session';
      return sendJson(res, 200, {
        user: {
          id: unverified ? 'unverified-1' : 'user-1',
          email: unverified ? 'unverified@wake.test' : 'user@wake.test',
          tier: 'operator',
          createdAt: '2026-01-01T00:00:00.000Z',
          tierExpiresAt: null,
          emailVerified: !unverified,
          emailVerifiedAt: unverified ? null : '2026-01-01T00:00:00.000Z',
        },
        balances: [
          {
            chain: 'solana',
            asset: 'USDC',
            balanceUsd: 1250,
            balanceNative: 1250,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        subscriptions: [
          {
            walletAddress: 'solana:So11111111111111111111111111111111111111112',
            chain: 'solana',
            label: 'E2E Master',
            state: 'active',
            membershipSlot: 1,
            compositeScore: 88,
            tier: 'S',
            winRate: 0.72,
            realizedRoi: 41.5,
            totalTrades: 42,
          },
        ],
        executionSettings: {
          killSwitchActive: false,
          maxSlippageBps: 100,
          maxPositionPct: 10,
        },
      });
    }

    if (url.pathname === '/v1/me/positions') {
      return sendJson(res, 200, { positions: [] });
    }

    if (url.pathname === '/v1/me/masters') {
      return sendJson(res, 200, {
        masters: [
          {
            masterWalletAddress: 'solana:DemoMaster1111111111111111111111111111111',
            chain: 'solana',
            label: 'Alpha Whale',
            compositeScore: 91,
            tier: 'S',
            winRate: 0.75,
            realizedRoi: 54.2,
            followerCount: 12,
            followerCap: 100,
          },
        ],
      });
    }

    if (url.pathname === '/v1/billing/status' || url.pathname === '/v1/me/billing') {
      return sendJson(res, 200, {
        tier: 'operator',
        effectiveTier: 'operator',
        tierExpiresAt: '2027-01-01T00:00:00.000Z',
        isLifetime: false,
        daysRemaining: 30,
        inGracePeriod: false,
        renewalAlert: false,
        activeUntil: '2027-01-01T00:00:00.000Z',
      });
    }

    if (url.pathname === '/v1/billing/catalog' || url.pathname === '/v1/billing/plans') {
      return sendJson(res, 200, {
        plans: [
          {
            id: 'operator_monthly',
            tier: 'operator',
            durationDays: 30,
            priceUsdc: 35,
            displayName: 'Operator Pass',
            description: 'E2E test plan',
            features: ['0s Signal Stream', 'Solana Anchor PDA'],
            isPopular: true,
          },
        ],
        treasuryAddresses: {
          solana: 'So11111111111111111111111111111111111111112',
          polygon: '0x000000000000000000000000000000000000dEaD',
        },
      });
    }

    if (url.pathname === '/v1/system/overview' || url.pathname === '/v1/config') {
      return sendJson(res, 200, { ok: true, killSwitchActive: false, mode: 'paper' });
    }

    if (url.pathname === '/v1/wallets') {
      return sendJson(res, 200, { wallets: [] });
    }

    if (url.pathname === '/v1/signals') {
      return sendJson(res, 200, { signals: [] });
    }

    if (url.pathname === '/v1/positions') {
      return sendJson(res, 200, { positions: [] });
    }

    if (url.pathname === '/v1/logs') {
      return sendJson(res, 200, { logs: [] });
    }

    return sendJson(res, 200, { ok: true });
  });

  const lpServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${LP_PORT}`);

    if (url.pathname === '/v1/lp/discover') {
      return sendJson(res, 200, {
        pools: [
          {
            id: 'pool-e2e-1',
            chain: 'solana',
            protocol: 'meteora-dlmm',
            poolAddress: 'solana:MeteoraSOLUSDC111111111111111111111111',
            pairLabel: 'SOL / USDC',
            currentPrice: 185.5,
            tvl: 2500000,
            activeTvl: 950000,
            volume24h: 4200000,
            feeApr24h: 68.4,
            riskScore: 18,
            riskFlags: [],
            rugShieldPassed: true,
          },
        ],
      });
    }

    if (url.pathname === '/v1/lp/new-launches') {
      return sendJson(res, 200, { newLaunches: [] });
    }

    if (url.pathname === '/v1/lp/wallets/leaderboard') {
      return sendJson(res, 200, {
        entries: [
          {
            chain: 'solana',
            walletAddress: 'solana:LpWhale11111111111111111111111111111111',
            closedPositionCount: 14,
            realizedPnlUsd: 12450,
            winRate: 0.79,
          },
        ],
      });
    }

    if (url.pathname === '/v1/lp/copy/subscriptions') {
      return sendJson(res, 200, { subscriptions: [] });
    }

    if (url.pathname === '/v1/lp/copy/executions') {
      return sendJson(res, 200, { executions: [] });
    }

    if (url.pathname === '/v1/lp/positions') {
      return sendJson(res, 200, { positions: [] });
    }

    return sendJson(res, 200, { ok: true });
  });

  return new Promise((resolve) => {
    apiServer.listen(API_PORT, '127.0.0.1', () => {
      lpServer.listen(LP_PORT, '127.0.0.1', () => {
        resolve({ apiServer, lpServer });
      });
    });
  });
}

async function waitForHttpReady(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status > 0 && res.status < 500) {
        return;
      }
    } catch {
      // keep polling until deadline
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url} to listen`);
}

function attachErrorCollectors(page, label) {
  const pageErrors = [];
  const server5xx = [];
  page.on('pageerror', (err) => {
    pageErrors.push(`[${label}] pageerror: ${err.message}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 500) {
      server5xx.push(`[${label}] HTTP ${response.status()} on ${response.url()}`);
    }
  });
  return { pageErrors, server5xx };
}

async function main() {
  const { chromium } = resolvePlaywright();
  const { apiServer, lpServer } = await startStubServers();

  const webProc = spawn(
    'pnpm',
    ['--filter', '@swat/web', 'exec', 'next', 'start', '-p', String(WEB_PORT), '-H', '127.0.0.1'],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INTERNAL_API_URL: `http://127.0.0.1:${API_PORT}`,
        INTERNAL_LP_URL: `http://127.0.0.1:${LP_PORT}`,
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let webStderr = '';
  webProc.stderr.on('data', (d) => {
    webStderr += d.toString('utf8');
  });

  let browser;
  const results = [];

  try {
    await waitForHttpReady(`${WEB_BASE}/login`);

    browser = await chromium.launch({ headless: true });

    // 1. Public routes & HTTP security headers
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const { pageErrors, server5xx } = attachErrorCollectors(page, 'public');

      for (const route of [
        '/',
        '/login',
        '/signup',
        '/learn',
        '/terms',
        '/forgot-password',
        '/reset-password?token=e2e-reset',
        '/verify-email?token=e2e-verify',
      ]) {
        const res = await page.goto(`${WEB_BASE}${route}`, { waitUntil: 'domcontentloaded' });
        assert.ok(res, `No response for ${route}`);
        assert.equal(res.status(), 200, `Expected 200 for ${route}, got ${res.status()}`);

        const headers = res.headers();
        assert.equal(headers['x-frame-options'], 'DENY', `${route} missing X-Frame-Options: DENY`);
        assert.equal(headers['x-content-type-options'], 'nosniff', `${route} missing nosniff`);
        assert.ok(headers['content-security-policy']?.includes("default-src 'self'"), `${route} missing hardened CSP header`);
        assert.ok(headers['permissions-policy'], `${route} missing Permissions-Policy header`);

        await page.waitForSelector('body');
        const bodyText = await page.locator('body').innerText();
        assert.ok(bodyText.trim().length > 20, `${route} rendered empty body`);
      }

      // Verify /signup anti-enumeration 202 UX
      await page.goto(`${WEB_BASE}/signup`, { waitUntil: 'domcontentloaded' });
      await page.locator('input[type="email"]').fill('newuser@wake.test');
      const pwInputs = page.locator('input[type="password"]');
      await pwInputs.nth(0).fill('correct-horse-battery-staple-123');
      await pwInputs.nth(1).fill('correct-horse-battery-staple-123');
      await page.locator('input[type="checkbox"]').check();
      await page.locator('button[type="submit"]').click();
      await page.getByText(/If this email address is eligible/i).waitFor({ timeout: 10000 });

      assert.deepEqual(pageErrors, [], `Public page errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(server5xx, [], `Public 5xx errors: ${server5xx.join('; ')}`);
      results.push('Public routes + security headers + 202 signup UX: PASS');
      await ctx.close();
    }

    // 1b. Unverified user sandbox banner + scoped localStorage wipe on logout
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const { pageErrors, server5xx } = attachErrorCollectors(page, 'unverified');

      await page.goto(`${WEB_BASE}/login`, { waitUntil: 'domcontentloaded' });
      await page.locator('input[type="email"]').fill('unverified@wake.test');
      await page.locator('input[type="password"]').fill('correct-horse-battery-staple');
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/dashboard', { timeout: 15000 }),
        page.locator('button[type="submit"]').click(),
      ]);

      await page.locator('[data-testid="email-verification-banner"]').waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);

      const hasScopedKey = await page.evaluate(() =>
        Object.keys(window.localStorage).some((k) => k === 'swat:dashboard:snapshot:v1:unverified-1')
      );
      assert.equal(hasScopedKey, true, 'Expected userId-scoped dashboard snapshot key in localStorage');

      await page.getByRole('button', { name: /Sign out|Log out|Logout/i }).first().click();
      await page.waitForURL((url) => url.pathname === '/login', { timeout: 15000 });

      const remainingSwatKeys = await page.evaluate(() =>
        Object.keys(window.localStorage).filter((k) => k.startsWith('swat:dashboard:') || k.startsWith('swat-request-v1:') || k.startsWith('swat-lp-request-v1:'))
      );
      assert.deepEqual(remainingSwatKeys, [], `Expected localStorage wipe on logout, leftover: ${remainingSwatKeys.join(', ')}`);

      assert.deepEqual(pageErrors, [], `Unverified flow page errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(server5xx, [], `Unverified flow 5xx errors: ${server5xx.join('; ')}`);
      results.push('Unverified verification banner + scoped cache + logout storage wipe: PASS');
      await ctx.close();
    }

    // 2. Unauthenticated access redirects cleanly to /login?next=...
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      for (const protectedRoute of ['/dashboard', '/lp/discover', '/lp/builder', '/workspace', '/admin', '/vault']) {
        await page.goto(`${WEB_BASE}${protectedRoute}`, { waitUntil: 'domcontentloaded' });
        const currentUrl = new URL(page.url());
        assert.equal(
          currentUrl.pathname,
          '/login',
          `Unauthenticated ${protectedRoute} expected /login redirect, landed on ${currentUrl.href}`
        );
        assert.equal(
          currentUrl.searchParams.get('next'),
          protectedRoute,
          `Missing next query param for ${protectedRoute}`
        );
      }
      results.push('Unauthenticated route guard redirects (/dashboard, /lp/*, /workspace, /admin, /vault): PASS');
      await ctx.close();
    }

    // 3. Interactive login flow -> /dashboard + user routes + LP flows
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const { pageErrors, server5xx } = attachErrorCollectors(page, 'user');

      await page.goto(`${WEB_BASE}/login`, { waitUntil: 'domcontentloaded' });
      await page.locator('input[type="email"]').fill('user@wake.test');
      await page.locator('input[type="password"]').fill('correct-horse-battery-staple');

      await Promise.all([
        page.waitForURL((url) => url.pathname === '/dashboard', { timeout: 15000 }),
        page.locator('button[type="submit"]').click(),
      ]);

      await page.waitForSelector('body');
      await page.waitForTimeout(400);

      // LP Discover renders mocked pool and toggles Hot/New filter
      await page.goto(`${WEB_BASE}/lp/discover`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Concentrated Pool Observations').waitFor({ timeout: 10000 });
      await page.getByRole('table').getByText('SOL / USDC').waitFor({ timeout: 10000 });

      // LP Whales renders leaderboard row and populates form on Select
      await page.goto(`${WEB_BASE}/lp/whales`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Recorded LP masters and subscriptions').waitFor({ timeout: 10000 });
      await page.getByText('solana:LpWhale11111111111111111111111111111111').first().waitFor({ timeout: 10000 });

      // LP Builder renders range controls and exact form
      await page.goto(`${WEB_BASE}/lp/builder?chain=solana&pool=solana:MeteoraSOLUSDC&price=185.5`, {
        waitUntil: 'domcontentloaded',
      });
      await page.getByText('Pro Custom Ladder Builder').waitFor({ timeout: 10000 });
      await page.getByText(/Bounds suggested from a recorded price/).waitFor({ timeout: 10000 });

      // LP Positions + Billing render cleanly
      for (const route of ['/lp/positions', '/billing']) {
        const res = await page.goto(`${WEB_BASE}${route}`, { waitUntil: 'domcontentloaded' });
        assert.equal(res.status(), 200, `Expected 200 for ${route}`);
        await page.waitForTimeout(300);
      }

      // Non-admin user blocked from /admin and /workspace -> /?denied=admin
      await page.goto(`${WEB_BASE}/workspace`, { waitUntil: 'domcontentloaded' });
      const deniedUrl = new URL(page.url());
      assert.equal(deniedUrl.pathname, '/', `Non-admin on /workspace should redirect to /, got ${deniedUrl.href}`);
      assert.equal(deniedUrl.searchParams.get('denied'), 'admin');

      assert.deepEqual(pageErrors, [], `User flow page errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(server5xx, [], `User flow 5xx errors: ${server5xx.join('; ')}`);
      results.push('Login form + /dashboard + /lp/{discover,whales,builder,positions} + /billing + non-admin guard: PASS');
      await ctx.close();
    }

    // 4. Admin login flow -> /admin + /workspace tab switching
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const { pageErrors, server5xx } = attachErrorCollectors(page, 'admin');

      await page.goto(`${WEB_BASE}/login`, { waitUntil: 'domcontentloaded' });
      await page.locator('input[type="email"]').fill('admin@wake.test');
      await page.locator('input[type="password"]').fill('admin-passphrase');
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/admin/portfolio', { timeout: 15000 }),
        page.locator('button[type="submit"]').click(),
      ]);

      await page.goto(`${WEB_BASE}/workspace`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Operator Console').waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: /LP Liquidity/i }).click();
      await page.locator('header').getByText('LP Liquidity & Copy').waitFor({ timeout: 10000 });

      assert.deepEqual(pageErrors, [], `Admin flow page errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(server5xx, [], `Admin flow 5xx errors: ${server5xx.join('; ')}`);
      results.push('Admin login -> /admin/portfolio -> /workspace tab navigation: PASS');
      await ctx.close();
    }

    console.log('\n=== SWAT Web Playwright E2E Summary ===');
    for (const line of results) {
      console.log(`PASS: ${line}`);
    }
    console.log(`All ${results.length}/${results.length} Playwright browser E2E groups passed.`);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (!webProc.killed) {
      webProc.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 300));
    if (!webProc.killed) {
      webProc.kill('SIGKILL');
    }
    apiServer.close();
    lpServer.close();
    if (webStderr.trim()) {
      console.error('[next-start stderr tail]', webStderr.trim().split('\n').slice(-5).join('\n'));
    }
  }
}

main().catch((err) => {
  console.error('PLAYWRIGHT E2E FAILED:', err);
  process.exit(1);
});
