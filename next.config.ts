import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // API-only service: the user and admin apps call it server-to-server.
  serverExternalPackages: ["@prisma/client", "@prisma/adapter-pg", "pg", "bcryptjs"],
  poweredByHeader: false,
};

export default nextConfig;
