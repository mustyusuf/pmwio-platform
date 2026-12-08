"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/session";
import { ROLES } from "@/lib/roles";
import { checkSmtpConnection, isEmailConfigured } from "@/lib/email";
import { retryFailedDeliveries } from "@/lib/email-tracking";

export type RetryState = { ok?: boolean; error?: string; message?: string } | null;

/** Resends a campaign's email to everyone it failed for. */
export async function retryEmailCampaign(_prev: RetryState, formData: FormData): Promise<RetryState> {
  const me = await getCurrentUser();
  if (!me || !(me.role === ROLES.ADMIN || me.role === ROLES.EXECUTIVE)) redirect("/dashboard");
  if (!isEmailConfigured()) return { error: "Email isn't set up on this server (SMTP settings are missing), so nothing can be sent." };

  const id = String(formData.get("id"));
  const result = await retryFailedDeliveries(id);
  if (!result) return { error: "That email record no longer exists." };
  if (result.retried === 0 && result.held > 0) {
    return { error: `The mail host's hourly sending limit is used up for now. ${result.held} recipient${result.held === 1 ? " is" : "s are"} queued and will go out automatically within the hour.` };
  }
  if (result.retried === 0) return { error: "Nothing to retry — every recipient already received it." };

  const campaign = await prisma.emailCampaign.findUnique({ where: { id }, select: { kind: true, label: true } });
  await prisma.activityLog.create({
    data: { userId: me.id, action: "EMAIL_RETRIED", detail: `${campaign?.label ?? id}: ${result.sent} of ${result.retried} delivered on retry` },
  });
  revalidatePath(`/dashboard/email-log/${id}`);
  revalidatePath("/dashboard/email-log");
  revalidatePath("/dashboard/quran-admin");
  const stillFailing = result.retried - result.sent;
  const queued = result.held > 0 ? ` ${result.held} more ${result.held === 1 ? "is" : "are"} queued and will send automatically (the mail host limits emails per hour).` : "";
  return {
    ok: true,
    message: (stillFailing === 0
      ? `Delivered to ${result.sent} recipient${result.sent === 1 ? "" : "s"}.`
      : `Delivered ${result.sent} of ${result.retried}; ${stillFailing} still failing.`) + queued,
  };
}

export type ConnectionState = { ok?: boolean; error?: string; settings?: string } | null;

/** Logs in to the mail server (sending nothing) so an admin can confirm the email settings work. */
export async function testEmailConnection(): Promise<ConnectionState> {
  const me = await getCurrentUser();
  if (!me || !(me.role === ROLES.ADMIN || me.role === ROLES.EXECUTIVE)) redirect("/dashboard");
  const result = await checkSmtpConnection();
  return result.ok ? { ok: true, settings: result.settings } : { error: result.error, settings: result.settings };
}
