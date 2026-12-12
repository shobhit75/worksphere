import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  compress: false, // gzip would buffer the AI SSE stream; nginx handles compression for other routes
  async rewrites() {
    const api = process.env.API_INTERNAL_URL || "http://api:4000";
    const analytics = process.env.ANALYTICS_INTERNAL_URL || "http://analytics:8000";
    return [
      { source: "/api/:path*", destination: `${api}/:path*` },
      { source: "/analytics/:path*", destination: `${analytics}/:path*` },
    ];
  },
};

export default nextConfig;
