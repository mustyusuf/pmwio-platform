import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/session";
import { ROLES } from "@/lib/roles";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Panel, formatDate } from "@/components/dashboard/ui";
import { VerseCreateForm } from "@/components/dashboard/VerseForm";
import { DeleteVerseButton } from "@/components/dashboard/DeleteVerseButton";
import { EmailUpcomingVerseButton, EmailVerseButton } from "@/components/dashboard/EmailVerseButton";
import { formatDateTime } from "@/lib/format";
import { togglePublishVerse } from "@/app/actions/quran";

export const metadata: Metadata = { title: "Weekly Verse" };

const STATUS_STYLE: Record<string, string> = {
  Draft: "bg-brand-100 text-brand-700",
  Scheduled: "bg-amber-100 text-amber-800",
  Live: "bg-emerald-100 text-emerald-800",
  Past: "bg-brand-100 text-brand-500",
};

export default async function QuranAdminPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/logout");
  if (user.role !== ROLES.ADMIN && user.role !== ROLES.EXECUTIVE) redirect("/dashboard");

  const [verses, memberCount] = await Promise.all([
    prisma.verse.findMany({
      orderBy: { weekOf: "desc" },
      include: { _count: { select: { recitations: true } } },
    }),
    prisma.user.count({ where: { active: true, role: ROLES.MEMBER } }),
  ]);
  // Latest announcement email per verse, so the admin can see how it went.
  const campaigns = await prisma.emailCampaign.findMany({
    where: { kind: { in: ["VERSE_LIVE", "VERSE_UPCOMING", "VERSE_REMINDER"] }, refId: { in: verses.map((v) => v.id) } },
    orderBy: { createdAt: "desc" },
  });
  const lastEmail = new Map<string, (typeof campaigns)[number]>();
  const lastReminder = new Map<string, (typeof campaigns)[number]>();
  const lastUpcoming = new Map<string, (typeof campaigns)[number]>();
  for (const c of campaigns) {
    const latest = c.kind === "VERSE_REMINDER" ? lastReminder : c.kind === "VERSE_UPCOMING" ? lastUpcoming : lastEmail;
    if (c.refId && !latest.has(c.refId)) latest.set(c.refId, c);
  }
  const liveVerseId = verses.find((v) => v.publishedAt && v.weekOf <= new Date())?.id;
  const pendingCount = liveVerseId
    ? await prisma.user.count({ where: { active: true, role: ROLES.MEMBER, recitations: { none: { verseId: liveVerseId } } } })
    : 0;
  const summarize = (c: (typeof campaigns)[number] | undefined) =>
    c ? { campaignId: c.id, sent: c.sent, failed: c.failed, total: c.total, when: formatDateTime(c.createdAt) } : null;

  // Verses are sorted by weekOf desc, so the first published one whose week
  // has begun is "Live" — everything published above it is "Scheduled" for
  // a future week, everything below it is "Past".
  const now = new Date();
  const liveId = verses.find((v) => v.publishedAt && v.weekOf <= now)?.id ?? null;
  function statusFor(v: (typeof verses)[number]) {
    if (!v.publishedAt) return "Draft";
    if (v.weekOf > now) return "Scheduled";
    if (v.id === liveId) return "Live";
    return "Past";
  }

  return (
    <>
      <PageHeader
        title="Weekly Verse"
        subtitle="Publish the verse members recite each week — audio, transliteration and translation."
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_1.4fr]">
        <Panel title="Add a verse">
          <VerseCreateForm />
        </Panel>

        <Panel title={`Verses (${verses.length})`}>
          {verses.length === 0 ? (
            <p className="text-sm text-brand-900/60">No verses yet. Add the first one to open the challenge.</p>
          ) : (
            <ul className="space-y-4">
              {verses.map((v) => {
                const status = statusFor(v);
                return (
                  <li key={v.id} className="rounded-2xl border border-brand-100 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-bold text-brand-950">{v.reference}</h3>
                          <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[status]}`}>
                            {status}
                          </span>
                        </div>
                        <p className="text-xs text-brand-900/50">
                          Week of {formatDate(v.weekOf)} · {v._count.recitations} recitation{v._count.recitations === 1 ? "" : "s"}
                        </p>
                        <p dir="rtl" lang="ar" className="font-arabic mt-2 text-right text-lg leading-relaxed text-brand-950">
                          {v.arabicText}
                        </p>
                        <p className="mt-1.5 text-sm text-brand-900/70">{v.transliteration}</p>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <form action={togglePublishVerse}>
                          <input type="hidden" name="id" value={v.id} />
                          <input type="hidden" name="publish" value={(!v.publishedAt).toString()} />
                          <button className="rounded-lg border border-brand-200 px-3 py-1.5 text-xs font-semibold text-brand-700 transition hover:bg-brand-50">
                            {v.publishedAt ? "Unpublish" : "Publish"}
                          </button>
                        </form>
                        <DeleteVerseButton id={v.id} recitationCount={v._count.recitations} />
                      </div>
                    </div>
                    {status === "Live" && (
                      <EmailVerseButton
                        id={v.id}
                        memberCount={memberCount}
                        pendingCount={pendingCount}
                        last={summarize(lastEmail.get(v.id))}
                        lastReminder={summarize(lastReminder.get(v.id))}
                      />
                    )}
                    {status === "Scheduled" && (
                      <EmailUpcomingVerseButton id={v.id} memberCount={memberCount} last={summarize(lastUpcoming.get(v.id))} />
                    )}
                    <audio controls src={`/api/verses/${v.id}/audio`} className="mt-3 w-full" />
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
