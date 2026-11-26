import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Loaded from node_modules at runtime (PGlite ships WASM + data files; pg is native-ish).
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
};

export default nextConfig;
