import { prisma } from "./db";
import { HttpError } from "./http";

// Fixed-window counters in Postgres: shared by every serverless instance, no extra service.
// Can move to Redis later without changing callers.

type Rule = { key: string; limit: number; windowSec: number };

/** Counts one hit; returns false (and how long to wait) once the limit is exceeded. */
export async function hit({ key, limit, windowSec }: Rule) {
  const rows = await prisma.$queryRaw<{ count: number; windowStart: Date }[]>`
    INSERT INTO "RateLimit" ("key", "count", "windowStart") VALUES (${key}, 1, now())
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "RateLimit"."windowStart" < now() - make_interval(secs => ${windowSec}) THEN 1 ELSE "RateLimit"."count" + 1 END,
      "windowStart" = CASE WHEN "RateLimit"."windowStart" < now() - make_interval(secs => ${windowSec}) THEN now() ELSE "RateLimit"."windowStart" END
    RETURNING "count", "windowStart"`;
  const { count, windowStart } = rows[0];
  const retryAfter = Math.max(1, Math.ceil((windowStart.getTime() + windowSec * 1000 - Date.now()) / 1000));
  // Occasionally clear expired counters.
  if (Math.random() < 0.01) {
    await prisma.$executeRaw`DELETE FROM "RateLimit" WHERE "windowStart" < now() - interval '1 day'`.catch(() => {});
  }
  return { allowed: count <= limit, retryAfter };
}

/** Checks a counter without adding to it. */
export async function peek({ key, limit, windowSec }: Rule) {
  const row = await prisma.rateLimit.findUnique({ where: { key } });
  if (!row || row.windowStart.getTime() + windowSec * 1000 < Date.now()) return { allowed: true, retryAfter: 0 };
  const retryAfter = Math.max(1, Math.ceil((row.windowStart.getTime() + windowSec * 1000 - Date.now()) / 1000));
  return { allowed: row.count < limit, retryAfter };
}

/** Throws 429 with Retry-After if any rule is exceeded. All rules are counted. */
export async function limit(...rules: Rule[]) {
  let wait = 0;
  for (const r of rules) {
    const res = await hit(r);
    if (!res.allowed) wait = Math.max(wait, res.retryAfter);
  }
  if (wait) {
    const minutes = Math.ceil(wait / 60);
    throw new HttpError(429, `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, {
      "Retry-After": String(wait),
    });
  }
}

/** Removes counters (e.g. after a successful login, or by an operator unlocking an account). */
export async function clearLimits(keys: string[]) {
  if (keys.length) await prisma.rateLimit.deleteMany({ where: { key: { in: keys } } });
}
