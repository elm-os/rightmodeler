"use client";

import { useState } from "react";

export type WaitlistProduct = "agent";

// What app/api/waitlist/route.ts answers about the newsletter, when the box was ticked.
type Newsletter = "subscribed" | "confirm" | "failed";

const NEWSLETTER_NOTE: Record<Newsletter, string> = {
  subscribed: "You’re also subscribed to the rightmodeler newsletter.",
  confirm:
    "To get the newsletter too, confirm your address from the email we sent you.",
  failed:
    "The newsletter signup didn’t go through. Try again with the form at the bottom of this page.",
};

type State =
  | { status: "idle" }
  | { status: "submitting" }
  | { status: "success"; newsletter?: Newsletter }
  | { status: "error"; message: string };

export function WaitlistForm({ product }: { product: WaitlistProduct }) {
  const [state, setState] = useState<State>({ status: "idle" });

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (state.status === "submitting") return;
    const data = new FormData(e.currentTarget);
    setState({ status: "submitting" });
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: data.get("email"),
          product,
          newsletter: data.get("newsletter") === "on",
        }),
      });
      const answer = (await res.json().catch(() => null)) as {
        error?: string;
        newsletter?: Newsletter;
      } | null;
      if (!res.ok) {
        setState({
          status: "error",
          message: answer?.error ?? "Something went wrong. Please try again.",
        });
        return;
      }
      setState({ status: "success", newsletter: answer?.newsletter });
    } catch {
      setState({
        status: "error",
        message: "Network error. Please try again.",
      });
    }
  }

  if (state.status === "success") {
    const note = state.newsletter && NEWSLETTER_NOTE[state.newsletter];
    return (
      <div role="status" className="max-w-md">
        <p className="text-body text-midnight-ink">
          You’re on the list. We’ll send one note when it opens.
        </p>
        {note && <p className="mt-2 text-body text-driftwood">{note}</p>}
      </div>
    );
  }

  const submitting = state.status === "submitting";

  return (
    <form onSubmit={onSubmit} className="flex w-full max-w-md flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row">
        <label htmlFor={`waitlist-email-${product}`} className="sr-only">
          Email address
        </label>
        <input
          id={`waitlist-email-${product}`}
          name="email"
          type="email"
          required
          placeholder="you@company.com"
          autoComplete="email"
          disabled={submitting}
          className="min-w-0 flex-1 rounded-xl border border-ash-border bg-parchment-white px-4 py-3 font-sans text-body text-midnight-ink placeholder:text-fog focus:outline-none focus:ring-2 focus:ring-midnight-ink/40 focus:ring-offset-2 focus:ring-offset-parchment-white disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex shrink-0 items-center justify-center rounded-xl bg-midnight-ink px-5 py-3 text-body font-medium text-parchment-white transition-transform duration-150 ease-out-strong active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-midnight-ink/40 focus-visible:ring-offset-2 focus-visible:ring-offset-parchment-white disabled:opacity-60"
        >
          {submitting ? "Sending…" : "Join the waitlist"}
        </button>
      </div>
      <label className="flex items-start gap-3 text-body text-driftwood">
        <input
          type="checkbox"
          name="newsletter"
          disabled={submitting}
          className="mt-1 size-4 shrink-0 accent-midnight-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-midnight-ink/40 focus-visible:ring-offset-2 focus-visible:ring-offset-parchment-white disabled:opacity-60"
        />
        Also send me the rightmodeler newsletter. Unsubscribe anytime.
      </label>
      {state.status === "error" && (
        <p role="alert" className="text-body text-driftwood">
          {state.message}
        </p>
      )}
    </form>
  );
}
