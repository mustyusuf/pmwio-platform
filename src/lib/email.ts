
import nodemailer, { type Transporter } from "nodemailer";
import { prisma } from "@/lib/db";
import { appUrl } from "@/lib/paystack";

// ---------------------------------------------------------------------------
// Transactional email over SMTP (the organization's cPanel mailbox) for Pious
// Muslim Women International Organization.
//
// Every email is best-effort: a failed or unconfigured send must NEVER break
// the user action that triggered it. sendEmail() therefore swallows all errors
// (logging them) and returns quietly when SMTP is not configured.
// ---------------------------------------------------------------------------

// Trimmed: a space or newline pasted along with the value in the hosting panel
// makes a correct password look wrong to the mail server.
const SMTP_HOST = process.env.SMTP_HOST?.trim();
const SMTP_PORT = Number(process.env.SMTP_PORT?.trim() || 465);
const SMTP_USER = process.env.SMTP_USER?.trim();
const SMTP_PASS = process.env.SMTP_PASS?.trim();
// Implicit TLS on 465 (cPanel's recommended setting); STARTTLS otherwise.
const SMTP_SECURE = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : SMTP_PORT === 465;
// The From header. Shared hosts reject mail whose From address doesn't belong
// to the authenticated mailbox, so this should be SMTP_USER (or an alias of it).
const EMAIL_FROM = process.env.EMAIL_FROM ?? (SMTP_USER ? `PMWIO <${SMTP_USER}>` : "PMWIO <noreply@piousmuslimwomen.org.ng>");
const REPLY_TO = process.env.EMAIL_REPLY_TO;
// Broadcasts (bcc) go out in batches this size — shared hosts cap recipients
// per message, and a single rejected batch shouldn't take the whole send down.
const BCC_BATCH_SIZE = Math.max(1, Number(process.env.EMAIL_BCC_BATCH_SIZE ?? 50));

/** Whether transactional email is configured (SMTP credentials are present). */
export function isEmailConfigured(): boolean {
  return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);
}

/** The bare sending address (e.g. "admin@piousmuslimwomen.org.ng"), for use as `to` on a bcc-only broadcast. */
export function orgEmailAddress(): string {
  return EMAIL_FROM.match(/<(.+)>/)?.[1] ?? EMAIL_FROM;
}

// One pooled connection per process: broadcasts send many messages back to
// back, and re-handshaking TLS for each is what makes SMTP slow.
const globalForMail = globalThis as unknown as { smtpTransport?: Transporter; authBlockedUntil?: number };

// After the mail host refuses our login, stop knocking for a while. Every
// further failed login looks like a password-guessing attack and can extend a
// block the host has put on this server, and the retries would fail anyway.
// Waiting recipients are retried automatically afterwards; "Check email
// connection" tries immediately and lifts the pause when it gets in.
const AUTH_BACKOFF_MS = 30 * 60 * 1000;
function transport(): Transporter {
  if (!globalForMail.smtpTransport) {
    globalForMail.smtpTransport = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      pool: true,
      maxConnections: 2,
    });
  }
  return globalForMail.smtpTransport;
}

export type Mail = { subject: string; html: string; text: string };

type SendArgs = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  /** Hidden recipients — e.g. a broadcast where members shouldn't see each other's addresses. */
  bcc?: string[];
};

/** `fatal` marks a problem with the mail setup itself (e.g. a wrong password), not with one address. */
export type DeliveryOutcome = { ok: boolean; error?: string; fatal?: boolean };

const NOT_CONFIGURED = "Email isn't set up on this server (SMTP settings are missing).";

const AUTH_FAILED =
  "The mail server refused the app's login (535 Incorrect authentication data). The SMTP username or password in the server settings is wrong or has changed.";

/** A login rejection, as opposed to a problem with one recipient. */
function isAuthError(err: unknown) {
  const e = err as { code?: string; responseCode?: number } | null;
  return e?.code === "EAUTH" || e?.responseCode === 535 || e?.responseCode === 534;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const addressOf = (a: string | { address?: string }) => (typeof a === "string" ? a : a.address ?? "").trim().toLowerCase();

/**
 * Sends one message (bcc lists are split into batches) and reports what the
 * mail server said about each hidden recipient — or about `to` when there is
 * no bcc. Never throws. This is the single place mail leaves the app; the
 * delivery log (src/lib/email-tracking.ts) builds on the per-address result.
 */
export async function dispatchEmail({ to, subject, html, text, replyTo, bcc }: SendArgs) {
  const recipients = (Array.isArray(to) ? to : [to]).map((r) => r?.trim()).filter((r): r is string => Boolean(r));
  const bccRecipients = bcc?.map((r) => r?.trim()).filter((r): r is string => Boolean(r)) ?? [];
  const outcomes = new Map<string, DeliveryOutcome>();
  const tracked = bccRecipients.length > 0 ? bccRecipients : recipients;

  if (recipients.length === 0) return { configured: true, threw: false, outcomes };
  if (!isEmailConfigured()) {
    console.warn(`[email] SMTP not configured — skipping "${subject}" to ${recipients.join(", ")}`);
    for (const r of tracked) outcomes.set(r.toLowerCase(), { ok: false, error: NOT_CONFIGURED });
    return { configured: false, threw: false, outcomes };
  }

  const batches: (string[] | undefined)[] = [];
  if (bccRecipients.length === 0) batches.push(undefined);
  for (let i = 0; i < bccRecipients.length; i += BCC_BATCH_SIZE) batches.push(bccRecipients.slice(i, i + BCC_BATCH_SIZE));

  if (Date.now() < (globalForMail.authBlockedUntil ?? 0)) {
    for (const m of tracked) outcomes.set(m.toLowerCase(), { ok: false, error: AUTH_FAILED, fatal: true });
    return { configured: true, threw: true, outcomes };
  }

  let threw = false;
  for (const batch of batches) {
    const members = (batch ?? recipients).map((r) => r.toLowerCase());
    try {
      const info = await transport().sendMail({
        from: EMAIL_FROM,
        to: recipients,
        subject,
        html,
        text,
        ...(replyTo ?? REPLY_TO ? { replyTo: replyTo ?? REPLY_TO } : {}),
        ...(batch?.length ? { bcc: batch } : {}),
      });
      const rejected = new Set((info.rejected ?? []).map(addressOf));
      for (const m of members) {
        outcomes.set(m, rejected.has(m) ? { ok: false, error: "Rejected by the mail server (address refused)." } : { ok: true });
      }
    } catch (err) {
      console.error(`[email] send failed for "${subject}":`, err);
      threw = true;
      if (isAuthError(err)) {
        globalForMail.authBlockedUntil = Date.now() + AUTH_BACKOFF_MS;
        // Wrong credentials fail every batch the same way, and each try is one
        // more failed login against the mail server — so stop after the first.
        for (const m of [...tracked].map((r) => r.toLowerCase())) {
          if (!outcomes.get(m)?.ok) outcomes.set(m, { ok: false, error: AUTH_FAILED, fatal: true });
        }
        break;
      }
      for (const m of members) outcomes.set(m, { ok: false, error: errorText(err) });
    }
  }
  return { configured: true, threw, outcomes };
}

/** What the running app is configured to log in with (never the password itself), to spot a typo or a cut-off password. */
function describeSmtpSettings() {
  return `Server ${SMTP_HOST ?? "(not set)"}:${SMTP_PORT} · username ${SMTP_USER ?? "(not set)"} · password ${SMTP_PASS ? `${SMTP_PASS.length} characters` : "(not set)"}`;
}

/** Connects and logs in to the mail server without sending anything — for the admin's "Check email connection" button. */
export async function checkSmtpConnection(): Promise<{ ok: true; settings: string } | { ok: false; error: string; settings: string }> {
  const settings = describeSmtpSettings();
  if (!isEmailConfigured()) return { ok: false, error: NOT_CONFIGURED, settings };
  try {
    await transport().verify();
    globalForMail.authBlockedUntil = 0;
    return { ok: true, settings };
  } catch (err) {
    if (isAuthError(err)) globalForMail.authBlockedUntil = Date.now() + AUTH_BACKOFF_MS;
    return { ok: false, error: isAuthError(err) ? AUTH_FAILED : errorText(err), settings };
  }
}

/** Send one email over SMTP (bcc lists are split into batches). Never throws. */
export async function sendEmail(args: SendArgs): Promise<boolean> {
  const result = await dispatchEmail(args);
  const hasRecipients = (Array.isArray(args.to) ? args.to : [args.to]).some((r) => r?.trim());
  return hasRecipients && result.configured && !result.threw;
}

/** Convenience: send a prepared template to one or more addresses. */
export function send(to: string | string[], mail: Mail, replyTo?: string) {
  return sendEmail({ to, ...mail, replyTo });
}

/** Active users' email addresses for the given roles (for broadcast alerts). */
export async function recipientsByRole(roles: string[]): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { active: true, role: { in: roles } },
    select: { email: true },
  });
  return users.map((u) => u.email).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Branded HTML layout
// ---------------------------------------------------------------------------

const BRAND = "#1A6B3A"; // PMWIO green
const ORG = "Pious Muslim Women International Organization";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type LayoutOptions = {
  /** Email subject line. Defaults to `heading` when omitted. */
  subject?: string;
  heading: string;
  intro?: string;
  /** Body paragraphs (plain text; rendered as <p>). */
  body: string[];
  cta?: { label: string; url: string };
  /** Key/value facts shown in a boxed panel (e.g. User ID, reference). */
  facts?: { label: string; value: string }[];
  footnote?: string;
};

/**
 * Renders a branded, email-client-safe HTML message plus a plain-text version.
 * Uses inline styles and table-free layout for broad compatibility.
 */
export function layout(opts: LayoutOptions): Mail {
  const link = appUrl();
  const logoUrl = `${link}/pmwio-logo.png`;

  const factsHtml = opts.facts?.length
    ? `<div style="margin:20px 0;padding:16px 18px;background:#f5f7f4;border:1px solid #e3e8e0;border-radius:8px;">
        ${opts.facts
          .map(
            (f) =>
              `<div style="font-size:14px;line-height:1.6;color:#333;"><span style="color:#6b7280;">${escapeHtml(
                f.label,
              )}:</span> <strong style="color:#111;">${escapeHtml(f.value)}</strong></div>`,
          )
          .join("")}
      </div>`
    : "";

  const ctaHtml = opts.cta
    ? `<div style="margin:28px 0;">
        <a href="${escapeHtml(opts.cta.url)}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 26px;border-radius:8px;">${escapeHtml(
          opts.cta.label,
        )}</a>
      </div>`
    : "";

  const bodyHtml = opts.body
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#333;">${p}</p>`)
    .join("");

  const introHtml = opts.intro
    ? `<p style="margin:0 0 18px;font-size:16px;line-height:1.6;color:#111;">${escapeHtml(opts.intro)}</p>`
    : "";

  const html = `<div style="margin:0;padding:24px 12px;background:#eef1ec;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e3e8e0;">
    <div style="background:#ffffff;padding:26px 28px 20px;text-align:center;border-bottom:3px solid ${BRAND};">
      <img src="${logoUrl}" alt="${ORG}" width="200" style="width:200px;max-width:72%;height:auto;display:inline-block;border:0;outline:none;text-decoration:none;" />
      <div style="margin-top:12px;color:#6b7280;font-size:12px;letter-spacing:.2px;">${ORG}</div>
    </div>
    <div style="padding:28px;">
      <h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#111;">${escapeHtml(opts.heading)}</h1>
      ${introHtml}
      ${bodyHtml}
      ${factsHtml}
      ${ctaHtml}
      ${opts.footnote ? `<p style="margin:22px 0 0;font-size:12.5px;line-height:1.6;color:#6b7280;">${opts.footnote}</p>` : ""}
    </div>
    <div style="padding:18px 28px;background:#f5f7f4;border-top:1px solid #e3e8e0;">
      <p style="margin:0;font-size:12px;line-height:1.6;color:#8a938c;">
        This is an automated message from ${ORG}.<br/>
        <a href="${link}" style="color:${BRAND};text-decoration:none;">${link.replace(/^https?:\/\//, "")}</a>
      </p>
    </div>
  </div>
</div>`;

  // Plain-text fallback.
  const textParts: string[] = [opts.heading, ""];
  if (opts.intro) textParts.push(opts.intro, "");
  for (const p of opts.body) textParts.push(stripTags(p));
  if (opts.facts?.length) {
    textParts.push("");
    for (const f of opts.facts) textParts.push(`${f.label}: ${f.value}`);
  }
  if (opts.cta) textParts.push("", `${opts.cta.label}: ${opts.cta.url}`);
  if (opts.footnote) textParts.push("", stripTags(opts.footnote));
  textParts.push("", `— ${ORG}`, link);

  return { subject: opts.subject ?? opts.heading, html, text: textParts.join("\n") };
}

function stripTags(s: string): string {
  return s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
}

/** Absolute URL for a path within the app (used in CTA links). */
export function link(path: string): string {
  return `${appUrl()}${path.startsWith("/") ? path : `/${path}`}`;
}
