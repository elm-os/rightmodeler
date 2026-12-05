import Link from "next/link";
import { LogoMark } from "@/components/icons";
import { Reveal } from "@/components/reveal";
import { NewsletterForm } from "@/components/sections/newsletter-form";
import { SocialLinks } from "@/components/sections/social-links";
import { LICENSE_URL } from "@/lib/site";

const linkClass =
  "rounded-sm text-driftwood transition-colors duration-150 ease-out hover:text-midnight-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-midnight-ink focus-visible:ring-offset-2 focus-visible:ring-offset-parchment-white";

export function Footer() {
  return (
    <footer className="px-6 pt-16 pb-20 sm:px-10 sm:pt-24 sm:pb-24">
      <div className="mx-auto w-full max-w-4xl">
        <Reveal className="border-t border-ash-border pt-8">
          <h2 className="max-w-xl text-balance font-display text-heading text-midnight-ink sm:text-heading-lg lg:text-display">
            Take the work out of the loop.
          </h2>
          <p className="mt-5 max-w-md text-body text-driftwood">
            The CLI validates swaps to cheaper or newer models on your traces,
            the self-hosted agent runs the maintenance loop on a schedule, and
            Crucible gives you open-source observability for agents and MCP
            servers. Today, the final yes stays yours.
          </p>
          <div className="mt-8 max-w-md">
            <NewsletterForm />
            <p className="mt-3 font-mono text-caption text-fog">
              Get the rightmodeler newsletter by email. Unsubscribe anytime.
            </p>
          </div>
        </Reveal>

        <Reveal
          delay={0.07}
          className="mt-12 flex flex-wrap items-center justify-between gap-x-8 gap-y-5"
        >
          <span className="inline-flex items-center gap-2 text-midnight-ink">
            <LogoMark height={18} />
            <span className="wordmark">rightmodeler</span>
          </span>
          <nav
            aria-label="Footer"
            className="flex flex-wrap items-center gap-x-6 gap-y-3 text-body"
          >
            <Link href="/how-it-works" className={linkClass}>
              How it works
            </Link>
            <Link href="/use-cases/reduce-llm-costs" className={linkClass}>
              Use cases
            </Link>
            <Link href="/case-study" className={linkClass}>
              Case studies
            </Link>
            <Link href="/integrations" className={linkClass}>
              Integrations
            </Link>
            <Link href="/vs" className={linkClass}>
              Compare
            </Link>
            <Link href="/manifesto" className={linkClass}>
              Manifesto
            </Link>
            <Link href="/glossary" className={linkClass}>
              Glossary
            </Link>
            <Link href="/agent" className={linkClass}>
              Agent
            </Link>
            <Link href="/crucible" className={linkClass}>
              Crucible
            </Link>
            <Link href="/about" className={linkClass}>
              About
            </Link>
            <Link href="/blog" className={linkClass}>
              Blog
            </Link>
            <Link href="/feedback" className={linkClass}>
              Feedback
            </Link>
            <Link href="/contact" className={linkClass}>
              Contact
            </Link>
            <SocialLinks className="-ml-2" />
          </nav>
        </Reveal>

        <Reveal delay={0.14} className="mt-10 space-y-1.5">
          <nav
            aria-label="Legal"
            className="flex flex-wrap gap-x-5 gap-y-2 pb-1"
          >
            <Link
              href="/privacy"
              className={`font-mono text-caption ${linkClass}`}
            >
              Privacy policy
            </Link>
            <Link
              href="/terms"
              className={`font-mono text-caption ${linkClass}`}
            >
              Terms of service
            </Link>
            <a
              href={LICENSE_URL}
              target="_blank"
              rel="noreferrer noopener"
              className={`font-mono text-caption ${linkClass}`}
            >
              MIT license
            </a>
          </nav>
          <p className="font-mono text-caption text-fog">
            rightmodeler · © 2026 rightmodeler · an ELM-OS project
          </p>
        </Reveal>
      </div>
    </footer>
  );
}
