import type { NextConfig } from 'next';
import path from 'node:path';

import { resolveBackendTarget } from './lib/backend-target';

const BACKEND_API_INTERNAL_URL = resolveBackendTarget('api');
const BACKEND_LP_INTERNAL_URL = resolveBackendTarget('lp');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: process.env.VERCEL
    ? path.resolve(__dirname, '.')
    : path.resolve(__dirname, '../../'),
  async headers() {
    const isProd = process.env.NODE_ENV === 'production';
    const scriptSrc = isProd
      ? "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://challenges.cloudflare.com";
    const connectSrc = isProd
      ? "connect-src 'self' https: wss:"
      : "connect-src 'self' http: https: ws: wss:";
    const csp = [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      scriptSrc,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com https://fonts.reown.com",
      "img-src 'self' data: blob: https:",
      connectSrc,
      "frame-src https://challenges.cloudflare.com"
    ].join('; ');

    return [{
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: csp },
        { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' }
      ]
    }];
  },
  async rewrites() {
    const apiTarget = BACKEND_API_INTERNAL_URL.replace(/\/+$/, '');
    const lpTarget = BACKEND_LP_INTERNAL_URL.replace(/\/+$/, '');
    return [
      {
        source: '/v1/lp/:path*',
        destination: `${lpTarget}/v1/lp/:path*`
      },
      {
        source: '/v1/:path*',
        destination: `${apiTarget}/v1/:path*`
      }
    ];
  },
  webpack: (config) => {
    config.resolve = config.resolve || {};
    config.resolve.extensionAlias = {
      '.js': ['.ts', '.tsx', '.js'],
      '.jsx': ['.tsx', '.jsx'],
      '.mjs': ['.mts', '.mjs']
    };
    config.resolve.fallback = {
      ...config.resolve.fallback,
      '@x402/evm': false,
      '@x402/evm/upto/client': false,
      '@x402/evm/exact/client': false,
      '@coinbase/cdp-sdk': false,
    };
    config.externals = [...(config.externals || []), '@x402/evm', '@coinbase/cdp-sdk'];
    return config;
  }
};

export default nextConfig;
