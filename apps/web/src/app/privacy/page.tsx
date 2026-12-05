import type { Metadata } from "next";
import { JsonLd } from "@/components/json-ld";
import { A, H2, Lead, LI, P, Prose, UL } from "@/components/blog/prose";
import { PageHero } from "@/components/sections/page-hero";
import { PageShell } from "@/components/sections/page-shell";
import { RelatedLinks } from "@/components/sections/related-links";
import { breadcrumbLd, pageMetadata } from "@/lib/seo";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: "Privacy policy",
  description:
    "How rightmodeler handles your information: what this site collects (very little), how it is used, where it lives, and how to reach us.",
  path: "/privacy",
});

export default function PrivacyPage() {
  return (
    <PageShell>
      <JsonLd data={breadcrumbLd("Privacy policy", "/privacy")} />

      <PageHero
        eyebrow="Legal"
        title="Privacy policy"
        lede="What this site collects (very little), how it is used, and the choices you have."
        gradient={false}
      />

      <div aria-hidden className="h-px w-full bg-ash-border" />

      <section className="bg-parchment-white py-16 sm:py-20">
        <Prose>
          <p className="font-mono text-caption uppercase text-fog">
            Last updated December 4, 2026
          </p>

          <Lead>
            The short version: we collect almost nothing, what you hand us stays
            with the team, and every list we run is one email away from removal.
          </Lead>

          <H2>Who we are</H2>
          <P>
            rightmodeler is an ELM-OS project (referred to here as rightmodeler,
            we, or us). We operate this website at www.rightmodeler.com.
            Questions about this policy reach us at{" "}
            <A href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</A>.
          </P>

          <H2>What we collect</H2>
          <P>Two kinds of information, both small.</P>
          <UL>
            <LI>
              Information you give us. If you join the Crucible or hosted
              rightmodeler agent waitlist, we collect your email address. If you
              subscribe to the rightmodeler newsletter, in the footer or with
              the box on the waitlist form, we collect your email address and
              pass your IP address to our newsletter service, which uses it only
              to limit repeated signups. If you send feedback, we collect your
              email address and your message. If you have a coding agent send it
              for you, we collect the message and, when the agent adds them, its
              name, the rightmodeler version, a line of context such as the
              command that ran, and an email address for a reply.
            </LI>
            <LI>
              Information collected automatically. We use Vercel Analytics to
              understand aggregate site usage: pages viewed, referrers, country,
              and device type. It is anonymized, does not use advertising
              cookies, and does not follow you across other sites.
            </LI>
          </UL>

          <H2>How we use it</H2>
          <UL>
            <LI>
              To send you the note you asked for when you joined a waitlist.
            </LI>
            <LI>
              To send you the rightmodeler newsletter, if you subscribed. Every
              issue has an unsubscribe link.
            </LI>
            <LI>To read, and usually answer, the feedback you send us.</LI>
            <LI>
              To understand which pages are useful so we can improve the site.
            </LI>
          </UL>
          <P>
            We do not sell or rent your information, and we do not add you to
            marketing lists you did not ask for.
          </P>

          <H2>Where it lives</H2>
          <P>
            Waitlist and feedback submissions are delivered by Resend as email
            to the founding team&rsquo;s inboxes. Newsletter subscriptions are
            kept by our newsletter service at newsletter.aakashharish.com, which
            stores them in MongoDB Atlas and sends each issue through Amazon
            SES. The site itself is hosted on Vercel, whose infrastructure
            processes requests in order to serve these pages.
          </P>

          <H2>Third parties</H2>
          <P>
            These services process data on our behalf: Vercel (hosting for this
            site and our newsletter service, and anonymized analytics), Resend
            (email delivery for waitlist and feedback submissions), MongoDB
            Atlas (storage for newsletter subscriptions), Amazon SES (newsletter
            delivery), and Upstash (signup limits and background jobs for the
            newsletter service). Links that leave this site, to GitHub or
            LinkedIn for example, are governed by those sites&rsquo; own
            policies.
          </P>

          <H2>Your choices</H2>
          <P>
            Email us at <A href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</A>{" "}
            to ask what we hold about you, to correct it, or to have it deleted.
            We honor deletion requests without ceremony.
          </P>

          <H2>Children</H2>
          <P>
            This site is not directed to children under 13, and we do not
            knowingly collect their information.
          </P>

          <H2>Changes</H2>
          <P>
            If this policy changes, we will update this page and the date at the
            top. Meaningful changes get called out plainly, not buried.
          </P>

          <div className="border-t border-ash-border pt-8">
            <RelatedLinks
              links={[
                { href: "/terms", label: "Terms of service" },
                { href: "/feedback", label: "Send us feedback" },
              ]}
            />
          </div>
        </Prose>
      </section>
    </PageShell>
  );
}
