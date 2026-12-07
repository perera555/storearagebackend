// Transactional email through Resend (https://resend.com/docs/api-reference/emails/send-email).
// Needs RESEND_API_KEY and MAIL_FROM (an address on a domain verified in Resend).
// Without them, emails are not sent: they are logged without their links, and, only when
// ENABLE_TEST_MAILBOX=1 outside production, kept in memory for the automated tests.

export type Mail = { to: string; subject: string; text: string; html: string };

type Box = { at: number; mail: Mail }[];
const g = globalThis as unknown as { __testMailbox?: Box };

export function testMailboxEnabled() {
  return process.env.ENABLE_TEST_MAILBOX === "1" && process.env.VERCEL_ENV !== "production";
}

export function testMailbox(): Box {
  g.__testMailbox ??= [];
  return g.__testMailbox;
}

export function emailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

export async function sendMail(mail: Mail) {
  if (testMailboxEnabled()) {
    const box = testMailbox();
    box.push({ at: Date.now(), mail });
    if (box.length > 500) box.splice(0, box.length - 500);
  }
  if (!emailConfigured()) {
    console.info(`[mail not sent: RESEND_API_KEY/MAIL_FROM not set] "${mail.subject}"`);
    return { sent: false };
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
  });
  if (!res.ok) {
    console.error("Resend error", res.status, (await res.text()).slice(0, 200));
    return { sent: false };
  }
  return { sent: true };
}

export const appUrl = () => (process.env.USER_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Simple branded email with one button. */
export function layout(title: string, intro: string, button?: { label: string; url: string }, footer?: string) {
  const text = [title, "", intro, button ? `\n${button.label}: ${button.url}` : "", footer ? `\n${footer}` : ""].join("\n");
  const html = `<!doctype html><html><body style="margin:0;background:#0b1220;font-family:Arial,sans-serif;color:#e2e8f0">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="font-weight:700;font-size:18px;color:#fff;margin:0 0 24px">STORLYTIC Cloud</p>
<h1 style="font-size:22px;color:#fff;margin:0 0 12px">${esc(title)}</h1>
<p style="line-height:1.6;color:#cbd5e1">${esc(intro)}</p>
${button ? `<p style="margin:28px 0"><a href="${esc(button.url)}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">${esc(button.label)}</a></p><p style="font-size:12px;color:#64748b;word-break:break-all">${esc(button.url)}</p>` : ""}
${footer ? `<p style="font-size:12px;color:#64748b;margin-top:28px">${esc(footer)}</p>` : ""}
</div></body></html>`;
  return { text, html };
}
