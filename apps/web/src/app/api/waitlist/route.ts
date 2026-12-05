// Answers ok only after Resend takes the email: no fake success.
// Node.js runtime: React Email rendering isn't Edge-safe.

import { Resend } from "resend";
import { WaitlistNotification } from "@/emails/waitlist-notification";
import { addToNewsletter, clientIp } from "@/lib/newsletter";

const RECIPIENTS = ["me@aakashharish.com", "me@ameyalambat.com"];
// Verified Resend sending domain (rightmodeler.com).
const FROM = "rightmodeler <inquiry@rightmodeler.com>";

// Good-enough shape check to reject obvious junk before calling Resend.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: Request) {
  let email: unknown;
  let product: unknown;
  let newsletter: unknown;
  try {
    const body = (await request.json()) as {
      email?: unknown;
      product?: unknown;
      newsletter?: unknown;
    } | null;
    email = body?.email;
    product = body?.product;
    newsletter = body?.newsletter;
  } catch {
    return Response.json({ error: "Invalid request." }, { status: 400 });
  }

  // Only the hosted agent has a waitlist; a form left open on the old Crucible page lands here.
  if (product !== "agent") {
    return Response.json(
      { error: "This waitlist is closed." },
      { status: 400 },
    );
  }

  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) {
    return Response.json(
      { error: "Enter a valid email address." },
      { status: 400 },
    );
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error("RESEND_API_KEY is not set: cannot send waitlist email.");
    return Response.json(
      { error: "Waitlist is temporarily unavailable. Please try again later." },
      { status: 500 },
    );
  }

  const clean = email.trim();
  const submittedAt = new Date().toISOString();
  const resend = new Resend(apiKey);

  // The template is called as a function (Resend renders it) so this stays a route.ts with no JSX.
  const { error } = await resend.emails.send({
    from: FROM,
    to: RECIPIENTS,
    replyTo: clean,
    subject: `New rightmodeler agent waitlist signup: ${clean}`,
    react: WaitlistNotification({ email: clean, submittedAt }),
    text: `New rightmodeler agent waitlist signup: ${clean}\nSubmitted ${submittedAt} · www.rightmodeler.com/agent`,
  });

  if (error) {
    console.error("Resend send failed:", error);
    return Response.json(
      { error: "Couldn't add you right now. Please try again." },
      { status: 502 },
    );
  }

  if (newsletter !== true) return Response.json({ ok: true });

  // They are on the waitlist already: the newsletter only adds a line to the answer, and never fails it.
  const { outcome } = await addToNewsletter({
    email: clean,
    ip: clientIp(request),
    tags: ["waitlist"],
    source: "rightmodeler.com/waitlist",
  });
  return Response.json({
    ok: true,
    newsletter:
      outcome === "subscribed" || outcome === "confirm" ? outcome : "failed",
  });
}
