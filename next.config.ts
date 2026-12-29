import path from "node:path";
import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  // A suite de integracao (tests/integration) sobe um `next dev` proprio; uma pasta
  // de build separada evita conflito com um `npm run dev` que ja esteja rodando.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  images: {
    localPatterns: [
      {
        pathname: "/**",
      },
    ],
    qualities: [75, 100],
  },
  turbopack: {
    root: configDirectory,
  },
};

export default nextConfig;
