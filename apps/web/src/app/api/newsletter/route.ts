// The footer's newsletter form. Answers ok only once the platform has the contact: no fake success.

import { addToNewsletter, clientIp } from "@/lib/newsletter";
import { CONTACT_EMAIL } from "@/lib/site";

// Good-enough shape check to reject obvious junk before calling the platform.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: Request) {
  let email: unknown;
  try {
    const body = (await request.json()) as { email?: unknown } | null;
    email = body?.email;
  } catch {
    return Response.json({ error: "Invalid request." }, { status: 400 });
  }

  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) {
    return Response.json(
      { error: "Enter a valid email address." },
      { status: 400 },
    );
  }

  const result = await addToNewsletter({
    email: email.trim(),
    ip: clientIp(request),
    source: "rightmodeler.com/footer",
  });
  switch (result.outcome) {
    case "subscribed":
    case "confirm":
      return Response.json({ ok: true, newsletter: result.outcome });
    case "refused":
      return Response.json(
        {
          error:
            result.message ??
            `That address can't get the newsletter. Check it, or write to ${CONTACT_EMAIL}.`,
        },
        { status: 400 },
      );
    case "limited":
      return Response.json(
        {
          error:
            "Too many signups from here. Please try again in a few minutes.",
        },
        { status: 429 },
      );
    case "unavailable":
      return Response.json(
        {
          error:
            "Couldn't subscribe you right now. Please try again in a few minutes.",
        },
        { status: 503 },
      );
  }
}
