import { prisma } from "@/lib/db";
import { json } from "@/lib/http";

export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return json({ status: "ok", database: "up", time: new Date().toISOString() });
  } catch {
    return json({ status: "degraded", database: "down", time: new Date().toISOString() }, 503);
  }
}
