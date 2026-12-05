"use client";

import { useState } from "react";

type State =
  | { status: "idle" }
  | { status: "submitting" }
  | { status: "success"; confirm: boolean }
  // invalid: the address is what failed, so the field says so too.
  | { status: "error"; message: string; invalid: boolean };

export function NewsletterForm() {
  const [state, setState] = useState<State>({ status: "idle" });

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (state.status === "submitting") return;
    const data = new FormData(e.currentTarget);
    setState({ status: "submitting" });
    try {
      const res = await fetch("/api/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: data.get("email") }),
      });
      const answer = (await res.json().catch(() => null)) as {
        error?: string;
        newsletter?: string;
      } | null;
      if (!res.ok) {
        setState({
          status: "error",
          message: answer?.error ?? "Something went wrong. Please try again.",
          invalid: res.status === 400,
        });
        return;
      }
      setState({
        status: "success",
        confirm: answer?.newsletter === "confirm",
      });
    } catch {
      setState({
        status: "error",
        message: "Network error. Please try again.",
        invalid: false,
      });
    }
  }

  if (state.status === "success") {
    return (
      <p role="status" className="text-body text-midnight-ink">
        {state.confirm
          ? "Check your inbox and confirm your address to start getting the newsletter."
          : "You’re subscribed to the rightmodeler newsletter."}
      </p>
    );
  }

  const submitting = state.status === "submitting";
  const error = state.status === "error" ? state : null;

  return (
    <form onSubmit={onSubmit} className="flex w-full flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row">
        <label htmlFor="newsletter-email" className="sr-only">
          Email address for the rightmodeler newsletter
        </label>
        <input
          id="newsletter-email"
          name="email"
          type="email"
          required
          placeholder="you@company.com"
          autoComplete="email"
          disabled={submitting}
          aria-invalid={error?.invalid || undefined}
          aria-describedby={error ? "newsletter-error" : undefined}
          // An answer about what was typed stops being true once it changes.
          onChange={() => {
            if (error) setState({ status: "idle" });
          }}
          className="min-w-0 flex-1 rounded-xl border border-ash-border bg-parchment-white px-4 py-3 font-sans text-body text-midnight-ink placeholder:text-fog focus:outline-none focus:ring-2 focus:ring-midnight-ink/40 focus:ring-offset-2 focus:ring-offset-parchment-white disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex shrink-0 items-center justify-center rounded-xl bg-midnight-ink px-5 py-3 text-body font-medium text-parchment-white transition-transform duration-150 ease-out-strong active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-midnight-ink/40 focus-visible:ring-offset-2 focus-visible:ring-offset-parchment-white disabled:opacity-60"
        >
          {submitting ? "Subscribing…" : "Subscribe"}
        </button>
      </div>
      {error && (
        <p
          id="newsletter-error"
          role="alert"
          className="text-body text-driftwood"
        >
          {error.message}
        </p>
      )}
    </form>
  );
}
