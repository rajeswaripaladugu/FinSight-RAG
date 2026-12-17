import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Ensure compact vector index files in web/data/ are bundled into the Vercel /api/chat serverless function
  outputFileTracingIncludes: {
    "/api/chat": ["./data/**/*"],
    "/api/documents": ["./data/index.json"],
    "/api/page-text": ["./data/**/*"],
    "/api/pdf/[filename]": ["./data/index.json"],
  },
};

export default nextConfig;
