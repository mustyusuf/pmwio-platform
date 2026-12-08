import { prisma } from "@/lib/db";
import { dispatchEmail, isEmailConfigured, orgEmailAddress, type DeliveryOutcome, type Mail } from "@/lib/email";

// ---------------------------------------------------------------------------
// Delivery log. Every member-facing blast that admins may need to follow up on
// (verse announcements, the monthly top-10 recap, broadcasts) is sent through
// here so each recipient's result is recorded and failures can be retried.
//
// "Sent" means the mail server accepted the message for that address. A later
// bounce or a spam-folder landing happens after that and isn't visible to us.
// ---------------------------------------------------------------------------

export type CampaignKind = "VERSE_LIVE" | "VERSE_UPCOMING" | "VERSE_REMINDER" | "MONTHLY_RECAP" | "MONTHLY_CONGRATS" | "BROADCAST";

export const CAMPAIGN_KIND_LABEL: Record<string, string> = {
  VERSE_LIVE: "Weekly verse announcement",
  VERSE_UPCOMING: "Upcoming verse notice",
  VERSE_REMINDER: "Weekly verse reminder",
  MONTHLY_RECAP: "Monthly top 10 (all members)",
  MONTHLY_CONGRATS: "Top 10 congratulations",
  BROADCAST: "Broadcast",
};

export type Recipient = { email: string; name?: string | null };

type CampaignMeta = { kind: CampaignKind; label: string; refId?: string; triggeredById?: string | null };

/** `held` is the part of `failed` that was never attempted: it's waiting for the hourly sending allowance. */
export type CampaignSummary = { id: string; total: number; sent: number; failed: number; held: number };

/** Why a recipient hasn't been emailed yet (shown in the delivery log). */
export const HELD_BACK = "Waiting its turn — the mail host only allows a limited number of emails per hour. It will send automatically.";

// Shared hosting caps how many emails a domain may send per hour (150 on this
// one) and silently discards the rest, so a 230-member blast loses members.
// Stay comfortably under it: whatever doesn't fit this hour waits and goes out
// automatically in the next ticks. Lower or raise it with EMAIL_MAX_PER_HOUR.
function hourlyLimit() {
  const n = Number(process.env.EMAIL_MAX_PER_HOUR);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100;
}

/** How many more emails may go out in this hour's allowance. */
async function sendBudget() {
  const used = await prisma.emailDelivery.count({ where: { status: "SENT", updatedAt: { gt: new Date(Date.now() - 3600_000) } } });
  return Math.max(0, hourlyLimit() - used);
}

function dedupe(recipients: Recipient[]) {
  const seen = new Map<string, Recipient>();
  for (const r of recipients) {
    const email = r.email?.trim().toLowerCase();
    if (email && !seen.has(email)) seen.set(email, { email, name: r.name });
  }
  return [...seen.values()];
}

const tally = (outcomes: DeliveryOutcome[]) => {
  const sent = outcomes.filter((o) => o.ok).length;
  return { sent, failed: outcomes.length - sent };
};

/** One message to many people (bcc, so addresses stay private), logged per recipient. */
export async function sendTrackedBulk(meta: CampaignMeta & { mail: Mail; recipients: Recipient[] }): Promise<CampaignSummary | null> {
  const recipients = dedupe(meta.recipients);
  if (recipients.length === 0) return null;

  // Only what fits in this hour's allowance goes now; the rest are queued.
  const budget = await sendBudget();
  const now = recipients.slice(0, budget);
  const held = recipients.length - now.length;
  const outcomes = now.length > 0 ? (await dispatchEmail({ to: orgEmailAddress(), bcc: now.map((r) => r.email), ...meta.mail })).outcomes : new Map<string, DeliveryOutcome>();
  const results: DeliveryOutcome[] = recipients.map((r, i) =>
    i < now.length ? outcomes.get(r.email) ?? { ok: false, error: "No result from the mail server." } : { ok: false, error: HELD_BACK },
  );
  const counts = tally(results);

  const campaign = await prisma.emailCampaign.create({
    data: {
      kind: meta.kind,
      label: meta.label,
      refId: meta.refId,
      subject: meta.mail.subject,
      html: meta.mail.html,
      text: meta.mail.text,
      total: recipients.length,
      ...counts,
      triggeredById: meta.triggeredById ?? null,
      deliveries: {
        create: recipients.map((r, i) => ({
          email: r.email,
          name: r.name ?? null,
          status: results[i].ok ? "SENT" : "FAILED",
          error: results[i].ok ? null : results[i].error ?? "Unknown error",
          attempts: i < now.length ? 1 : 0,
        })),
      },
    },
  });
  return { id: campaign.id, total: recipients.length, ...counts, held };
}

/** A different email per person (e.g. congratulations), logged per recipient. */
export async function sendTrackedIndividual(
  meta: CampaignMeta & { subject: string; items: { recipient: Recipient; mail: Mail }[] },
): Promise<CampaignSummary | null> {
  if (meta.items.length === 0) return null;

  let budget = await sendBudget();
  const rows: { email: string; name: string | null; outcome: DeliveryOutcome; mail: Mail; attempted: boolean }[] = [];
  for (const { recipient, mail } of meta.items) {
    const email = recipient.email.trim().toLowerCase();
    if (!email) continue;
    if (budget <= 0) {
      rows.push({ email, name: recipient.name ?? null, outcome: { ok: false, error: HELD_BACK }, mail, attempted: false });
      continue;
    }
    budget--;
    const { outcomes } = await dispatchEmail({ to: email, ...mail });
    rows.push({ email, name: recipient.name ?? null, outcome: outcomes.get(email) ?? { ok: false, error: "No result from the mail server." }, mail, attempted: true });
  }
  if (rows.length === 0) return null;
  const counts = tally(rows.map((r) => r.outcome));

  const campaign = await prisma.emailCampaign.create({
    data: {
      kind: meta.kind,
      label: meta.label,
      refId: meta.refId,
      subject: meta.subject,
      html: "",
      text: "",
      total: rows.length,
      ...counts,
      triggeredById: meta.triggeredById ?? null,
      deliveries: {
        create: rows.map((r) => ({
          email: r.email,
          name: r.name,
          status: r.outcome.ok ? "SENT" : "FAILED",
          error: r.outcome.ok ? null : r.outcome.error ?? "Unknown error",
          attempts: r.attempted ? 1 : 0,
          payload: JSON.stringify(r.mail),
        })),
      },
    },
  });
  return { id: campaign.id, total: rows.length, ...counts, held: rows.filter((r) => !r.attempted).length };
}

/** Tries again for every recipient of a campaign whose email failed. */
export async function retryFailedDeliveries(
  campaignId: string,
  /** For automatic retries: skip recipients already tried this many times or tried too recently. */
  limits?: { maxAttempts: number; notTriedSince: Date },
): Promise<{ retried: number; sent: number; held: number } | null> {
  const campaign = await prisma.emailCampaign.findUnique({
    where: { id: campaignId },
    include: {
      deliveries: {
        where: {
          status: "FAILED",
          ...(limits ? { attempts: { lt: limits.maxAttempts }, updatedAt: { lt: limits.notTriedSince } } : {}),
        },
      },
    },
  });
  if (!campaign) return null;
  const failed = campaign.deliveries;
  if (failed.length === 0) return { retried: 0, sent: 0, held: 0 };

  // Same hourly allowance as a fresh send: what doesn't fit stays queued, untouched.
  let budget = await sendBudget();
  const shared = failed.filter((d) => !d.payload).slice(0, budget);
  budget -= shared.length;
  const personal = failed.filter((d) => d.payload).slice(0, Math.max(0, budget));
  const attempt = [...shared, ...personal];
  const held = failed.length - attempt.length;
  // Anyone left waiting is queued, not failing: say so (clearing an old error such as a
  // login rejection) and reset their tries so the automatic follow-up always picks them up.
  const attemptIds = new Set(attempt.map((d) => d.id));
  const waiting = failed.filter((d) => !attemptIds.has(d.id) && d.error !== HELD_BACK);
  if (waiting.length > 0) {
    await prisma.emailDelivery.updateMany({ where: { id: { in: waiting.map((d) => d.id) } }, data: { error: HELD_BACK, attempts: 0 } });
  }
  if (attempt.length === 0) return { retried: 0, sent: 0, held };

  const outcomes = new Map<string, DeliveryOutcome>();
  if (shared.length > 0) {
    const mail = { subject: campaign.subject, html: campaign.html, text: campaign.text };
    const result = await dispatchEmail({ to: orgEmailAddress(), bcc: shared.map((d) => d.email), ...mail });
    result.outcomes.forEach((outcome, email) => outcomes.set(email, outcome));
  }
  for (const d of personal) {
    const mail = JSON.parse(d.payload!) as Mail;
    const result = await dispatchEmail({ to: d.email, ...mail });
    outcomes.set(d.email, result.outcomes.get(d.email) ?? { ok: false, error: "No result from the mail server." });
  }

  for (const d of attempt) {
    const outcome = outcomes.get(d.email) ?? { ok: false, error: "No result from the mail server." };
    await prisma.emailDelivery.update({
      where: { id: d.id },
      data: {
        status: outcome.ok ? "SENT" : "FAILED",
        error: outcome.ok ? null : outcome.error ?? "Unknown error",
        // A wrong mail password says nothing about this recipient, so it doesn't use up a try.
        ...(!outcome.ok && outcome.fatal ? {} : { attempts: { increment: 1 } }),
      },
    });
  }
  const [sent, failedNow] = await Promise.all([
    prisma.emailDelivery.count({ where: { campaignId, status: "SENT" } }),
    prisma.emailDelivery.count({ where: { campaignId, status: "FAILED" } }),
  ]);
  await prisma.emailCampaign.update({ where: { id: campaignId }, data: { sent, failed: failedNow } });
  return { retried: attempt.length, sent: attempt.filter((d) => outcomes.get(d.email)?.ok).length, held };
}

const AUTO_RETRY_KINDS = ["VERSE_LIVE", "VERSE_UPCOMING", "VERSE_REMINDER", "MONTHLY_RECAP", "MONTHLY_CONGRATS"];
const AUTO_RETRY_MAX_ATTEMPTS = 5; // the first send counts as attempt 1
const AUTO_RETRY_MIN_GAP_MS = 30 * 60 * 1000;
const AUTO_RETRY_WINDOW_MS = 7 * 24 * 3600 * 1000; // a challenge week

/**
 * Re-sends the member-facing Qur'an emails to anyone they failed for (a mail
 * host that was briefly down or over its hourly limit), so a hiccup doesn't
 * silently cost members their announcement or reminder. Each recipient gets
 * a few tries, spaced out, within a week of the original send; after
 * that an admin can still retry from the Email Delivery page.
 */
export async function retryRecentFailures() {
  // No point (and no attempts to spend) while email isn't configured.
  if (!isEmailConfigured()) return;
  for (const id of await pickAutoRetryCampaigns()) {
    await retryFailedDeliveries(id, { maxAttempts: AUTO_RETRY_MAX_ATTEMPTS, notTriedSince: new Date(Date.now() - AUTO_RETRY_MIN_GAP_MS) });
  }
}

/**
 * Which failed campaigns are still worth re-sending on their own. Only the
 * newest campaign per verse and kind (an admin pressing "Email members" again
 * would otherwise mean two copies go out once the mail works), and only while
 * the email is still relevant: an announcement or reminder for the verse that
 * is live now, or a heads-up for a verse that hasn't started yet. A reminder to
 * recite last week's verse is just noise. Admins can still retry any campaign
 * by hand from the Email Delivery page.
 */
export async function pickAutoRetryCampaigns(): Promise<string[]> {
  const now = new Date();
  const [campaigns, live] = await Promise.all([
    prisma.emailCampaign.findMany({
      where: { kind: { in: AUTO_RETRY_KINDS }, createdAt: { gt: new Date(now.getTime() - AUTO_RETRY_WINDOW_MS) } },
      orderBy: { createdAt: "desc" },
      select: { id: true, kind: true, refId: true, label: true, failed: true },
    }),
    prisma.verse.findFirst({ where: { publishedAt: { not: null }, weekOf: { lte: now } }, orderBy: { weekOf: "desc" }, select: { id: true } }),
  ]);
  const seen = new Set<string>();
  const upcoming = new Set(
    (
      await prisma.verse.findMany({
        where: { id: { in: campaigns.filter((c) => c.kind === "VERSE_UPCOMING" && c.refId).map((c) => c.refId as string) }, weekOf: { gt: now } },
        select: { id: true },
      })
    ).map((v) => v.id),
  );
  const picked: string[] = [];
  for (const c of campaigns) {
    const key = `${c.kind}:${c.refId ?? c.label}`;
    if (seen.has(key)) continue; // an older send for the same verse
    seen.add(key);
    if (c.failed === 0) continue;
    // Monthly emails aren't tied to a verse: the newest one per month is always worth finishing.
    if (!c.refId) {
      picked.push(c.id);
      continue;
    }
    const relevant = c.kind === "VERSE_UPCOMING" ? upcoming.has(c.refId) : c.refId === live?.id;
    if (relevant) picked.push(c.id);
  }
  return picked;
}
