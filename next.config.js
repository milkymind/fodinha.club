/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // No output:'standalone': Render runs `next start`, and Next 16
  // warns that next start does not work with standalone output.
  // Configure API routes
  async headers() {
    return [
      {
        source: '/api/(.*)',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-store, max-age=0',
          },
        ],
      },
    ];
  }
}

module.exports = nextConfig
