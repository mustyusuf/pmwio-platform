"use client";

import { useActionState } from "react";
import { PlugZap } from "lucide-react";
import { testEmailConnection, type ConnectionState } from "@/app/actions/email-log";

/** Logs in to the mail server (sending nothing) and says whether the email settings work. */
export function CheckEmailConnection() {
  const [state, action, isPending] = useActionState<ConnectionState, FormData>(testEmailConnection, null);
  return (
    <form action={action} className="space-y-2">
      <button
        disabled={isPending}
        className="inline-flex items-center gap-2 rounded-lg border border-brand-300 bg-white px-4 py-2.5 text-sm font-semibold text-brand-700 transition hover:bg-brand-50 disabled:opacity-60"
      >
        <PlugZap className="h-4 w-4" aria-hidden />
        {isPending ? "Checking…" : "Check email connection"}
      </button>
      {state?.ok && <p className="text-sm font-medium text-emerald-800">Connected — the mail server accepted the login. Emails can be sent.</p>}
      {state?.error && <p className="text-sm font-medium text-red-700">{state.error}</p>}
      {state?.settings && <p className="text-xs text-brand-900/60">The app is using: {state.settings}</p>}
    </form>
  );
}
