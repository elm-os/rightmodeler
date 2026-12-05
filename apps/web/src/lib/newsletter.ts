// Import-free on purpose: scripts/newsletter.test.mjs loads this file under Node's type stripping.

// The platform's own check on the visitor's address: a longer value fails its schema, and the whole signup with it.
const IP_PATTERN = /^[0-9a-f.:]{3,45}$/i;

export type NewsletterResult =
  | { outcome: "subscribed" }
  // The platform emailed a confirmation link: they join once they click it.
  | { outcome: "confirm" }
  // The address can't join: a typo, a domain that takes no email, or a contact the list can't email again (bounced or
  // complained). message is the platform's words for the person typing: "Did you mean ...?".
  | { outcome: "refused"; message?: string }
  | { outcome: "limited" }
  | { outcome: "unavailable" };

type Answer = {
  status?: unknown;
  error?: { code?: unknown; message?: unknown; reason?: unknown };
} | null;

// The visitor's address, for the platform's limit of 5 signups per visitor in 10 minutes. Vercel overwrites
// x-forwarded-for with the client's own address; behind other proxies the first entry is the client.
export function clientIp(request: Request): string | undefined {
  const first = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first && IP_PATTERN.test(first) ? first : undefined;
}

// Signs someone up through the platform's add_contact (POST /api/v1/contacts), which sends the welcome or confirmation
// email itself. Never throws and gives up after timeoutMs: a platform that is down, slow or not configured yet must not
// break or stall the page that asked. resubscribe lets someone who unsubscribed come back: with a signups only key the
// platform sends them its confirmation email and they rejoin once they click it, so typing their address can't.
export async function addToNewsletter(
  signup: { email: string; ip?: string; source: string; tags?: string[] },
  timeoutMs = 5000,
): Promise<NewsletterResult> {
  const {
    NEWSLETTER_API_URL: base,
    NEWSLETTER_API_KEY: key,
    NEWSLETTER_ID: newsletter,
  } = process.env;
  // Without NEWSLETTER_ID the platform picks the account's oldest newsletter, which is another list.
  if (!base || !key || !newsletter) {
    console.error(
      "NEWSLETTER_API_URL, NEWSLETTER_API_KEY or NEWSLETTER_ID is not set: skipped the newsletter signup.",
    );
    return { outcome: "unavailable" };
  }

  // Covers reading the body too, so a reply that stalls halfway gives up as well.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(new URL("/api/v1/contacts", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ newsletter, ...signup, resubscribe: true }),
      signal,
    });
    // A body that isn't JSON isn't the platform's answer; one the timeout cut off is a timeout.
    const answer = (await response.json().catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    })) as Answer;

    // The status, not the HTTP code: an address already on the list answers 200 with whatever status it has.
    if (response.ok && answer?.status === "active") {
      return { outcome: "subscribed" };
    }
    if (response.ok && answer?.status === "pending") {
      return { outcome: "confirm" };
    }
    if (response.ok && typeof answer?.status === "string") {
      return { outcome: "refused" };
    }
    if (response.status === 429) return { outcome: "limited" };
    // Only address_rejected is the visitor's to fix. invalid_request, a bad key or an unknown newsletter is ours.
    if (answer?.error?.reason === "address_rejected") {
      const { message } = answer.error;
      return {
        outcome: "refused",
        ...(typeof message === "string" && message ? { message } : {}),
      };
    }
    console.error(
      `Newsletter signup failed: HTTP ${response.status}`,
      answer?.error ?? "(not an answer from the platform)",
    );
  } catch (error) {
    // A timeout, a host that can't be reached, or a NEWSLETTER_API_URL that isn't a URL.
    console.error(
      "Newsletter signup failed:",
      String(error),
      (error as Error | undefined)?.cause ?? "",
    );
  }
  return { outcome: "unavailable" };
}
