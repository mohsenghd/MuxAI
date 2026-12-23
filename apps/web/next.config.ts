// Owner: LUNA (scaffolded by ASTRA).
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { securityHeaders } from './security-headers.ts';

const nextConfig: NextConfig = {
  // Engineers set NEXT_DIST_DIR=.next-<name> for their own dev/build runs.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // Internal packages ship TypeScript source.
  transpilePackages: ['@muxai/contracts', '@muxai/ui'],
  reactStrictMode: true,
  poweredByHeader: false,
  // Do not let `next dev` write AGENTS.md into the shared tree.
  agentRules: false,
  headers: async () => [{ source: '/:path*', headers: securityHeaders() }],
};

export default createNextIntlPlugin('./src/i18n/request.ts')(nextConfig);
