// Owner: LUNA (scaffolded by ASTRA).
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Engineers set NEXT_DIST_DIR=.next-<name> for their own dev/build runs.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // Internal packages ship TypeScript source.
  transpilePackages: ['@muxai/contracts', '@muxai/ui'],
  reactStrictMode: true,
  poweredByHeader: false,
};

export default nextConfig;
