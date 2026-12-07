import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@ticketbox/contracts'],
};

export default nextConfig;
