import type { NextConfig } from 'next';
const config: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ['@piyre/config', '@piyre/observability', '@piyre/ui'],
  experimental: { cpus: 1 },
};
export default config;
