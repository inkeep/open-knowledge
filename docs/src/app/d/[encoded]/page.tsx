import { ArrowUpRight } from 'lucide-react';
import type { Metadata } from 'next';
import { DotTexture } from '@/components/dot-texture';
import { SiteFooter } from '@/components/footer';
import { GitHubIcon } from '@/components/icons/github';
import { MarketingButton } from '@/components/marketing-button';
import { OkWordmark } from '@/components/ok-wordmark';
import { type SharedGitHubFile, sharedGitHubFileFromToken } from '@/lib/legacy-share-link';
import { ISOLATED, SITE_NAME, SITE_URL } from '@/lib/site';
import { UpgradeHero } from './upgrade-hero';

export const dynamic = 'force-static';

const DOWNLOAD_HREF = '/download?utm_content=legacy-share-link';
const CLOUD_APP_URL = ISOLATED?.cloud ?? 'https://app.openknowledge.com';
const TITLE = `Older share link · ${SITE_NAME}`;
const NOTICE = 'This link comes from an older version of OpenKnowledge and no longer opens here.';

function noticeFor(file: SharedGitHubFile | null): string {
  return file ? NOTICE : `${NOTICE} Ask the sender for a new link.`;
}

interface LegacySharePageProps {
  params: Promise<{ encoded: string }>;
}

export async function generateMetadata({ params }: LegacySharePageProps): Promise<Metadata> {
  const { encoded } = await params;
  const description = noticeFor(sharedGitHubFileFromToken(encoded));
  return {
    title: { absolute: TITLE },
    description,
    robots: { index: false, follow: true },
    openGraph: {
      siteName: SITE_NAME,
      title: TITLE,
      description,
      url: `${SITE_URL}/d/${encoded}`,
      type: 'website',
    },
  };
}

export default async function LegacySharePage({ params }: LegacySharePageProps) {
  const { encoded } = await params;
  const file = sharedGitHubFileFromToken(encoded);

  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden bg-slide-bg font-[family-name:var(--font-dm-sans)]">
      <DotTexture variant="right" className="top-0 right-0 w-60 sm:w-[42.5rem]" />
      <DotTexture variant="left" className="bottom-0 left-0 w-40 sm:w-72 lg:w-[32.1875rem]" />
      <header className="relative z-10 px-6">
        <div className="container mx-auto flex pt-8 md:pt-10">
          <a
            href="/"
            aria-label="OpenKnowledge home"
            className="inline-flex items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-slide-accent focus-visible:ring-offset-2"
          >
            <OkWordmark aria-hidden="true" className="h-8 w-auto text-slide-text" />
          </a>
        </div>
      </header>

      <main className="flex flex-1 flex-col">
        <UpgradeHero copy={<UpgradeCopy file={file} />} />
      </main>

      <div className="relative z-10">
        <SiteFooter />
      </div>
    </div>
  );
}

function UpgradeCopy({ file }: { file: SharedGitHubFile | null }) {
  return (
    <>
      <h1 className="text-balance text-[clamp(2.5rem,5.4vw,4.5rem)] font-light leading-[1.02] tracking-[-0.035em] text-slide-text">
        Sharing got an{' '}
        <span className="relative inline-block whitespace-nowrap">
          upgrade.
          <svg
            className="absolute -bottom-[0.08em] left-0 h-[0.18em] w-full"
            viewBox="0 0 286 14"
            fill="none"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              d="M3 11C45 3.5 91.5 1.5 143 5.5C194.5 9.5 241 7 283 3"
              stroke="var(--slide-accent)"
              strokeWidth="4"
              strokeLinecap="round"
            />
          </svg>
        </span>
      </h1>
      <p className="mt-5 max-w-[28rem] text-pretty text-[clamp(1.0625rem,1.5vw,1.25rem)] leading-normal text-slide-muted">
        {noticeFor(file)}
      </p>
      <div className="mt-9 flex flex-wrap items-center gap-x-7 gap-y-5">
        {!ISOLATED && (
          <MarketingButton href={DOWNLOAD_HREF} showIcon>
            Get OpenKnowledge
          </MarketingButton>
        )}
        {file ? (
          <a
            href={file.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex h-12 min-w-0 max-w-fit grow basis-48 items-center gap-2.5 rounded-full border border-slide-border px-[1.15rem] text-[0.9375rem] font-medium text-slide-text outline-none transition-colors hover:border-[color-mix(in_oklab,var(--slide-text)_35%,var(--slide-border))] hover:bg-[color-mix(in_oklab,var(--slide-text)_3%,transparent)] focus-visible:ring-2 focus-visible:ring-slide-accent focus-visible:ring-offset-2"
          >
            <GitHubIcon className="size-[1.05em] shrink-0" />
            <span className="min-w-0 truncate">
              View <span className="font-semibold">{file.name}</span>
              <span className="sr-only"> on GitHub (opens in a new tab)</span>
            </span>
            <ArrowUpRight
              aria-hidden="true"
              className="size-[0.9em] shrink-0 transition-transform duration-[250ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
            />
          </a>
        ) : (
          <a
            href={CLOUD_APP_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-sm text-[0.9375rem] text-slide-muted underline decoration-[color-mix(in_oklab,var(--slide-muted)_40%,transparent)] underline-offset-4 outline-none transition-colors hover:text-slide-text focus-visible:ring-2 focus-visible:ring-slide-accent focus-visible:ring-offset-2"
          >
            Use it in your browser
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )}
      </div>
    </>
  );
}
