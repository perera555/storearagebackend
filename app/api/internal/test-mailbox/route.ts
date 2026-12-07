import { HttpError, json, route } from "@/lib/http";
import { safeEqual } from "@/lib/security";
import { testMailbox, testMailboxEnabled } from "@/lib/mailer";

/**
 * Test-only: emails captured in memory so automated tests can follow links.
 * Exists only with ENABLE_TEST_MAILBOX=1 outside Vercel production, and needs INTERNAL_API_KEY.
 */
export const GET = route(async (request: Request) => {
  if (!testMailboxEnabled()) throw new HttpError(404, "Not found");
  const key = process.env.INTERNAL_API_KEY ?? "";
  if (!key || !safeEqual(request.headers.get("x-internal-key") ?? "", key)) throw new HttpError(401, "Unauthorized");
  const to = new URL(request.url).searchParams.get("to")?.toLowerCase();
  const mails = testMailbox()
    .filter((m) => !to || m.mail.to.toLowerCase() === to)
    .slice(-20)
    .reverse();
  return json({ mails: mails.map((m) => ({ at: m.at, to: m.mail.to, subject: m.mail.subject, text: m.mail.text })) });
});
