import { Banner } from 'fumadocs-ui/components/banner';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { DocsSidebarCta } from '@/components/docs-sidebar-cta';
import { DocsSidebarItem } from '@/components/docs-sidebar-item';
import { DocsSidebarSeparator } from '@/components/docs-sidebar-separator';
import { getDocsBuildGitHubStars } from '@/lib/github-stars';
import { baseOptions } from '@/lib/layout.shared';
import { ISOLATED } from '@/lib/site';
import { source } from '@/lib/source';

export default async function Layout({ children }: LayoutProps<'/docs'>) {
  const stars = ISOLATED ? null : (await getDocsBuildGitHubStars()).stars;
  return (
    <DocsLayout
      containerProps={{ className: 'mt-(--fd-banner-height)' }}
      tree={source.pageTree}
      sidebar={{
        banner: ISOLATED ? (
          <a className="underline underline-offset-4 hover:text-fd-primary" href={ISOLATED.cloud}>
            Open the web app
          </a>
        ) : (
          <DocsSidebarCta stars={stars} />
        ),
        components: { Item: DocsSidebarItem, Separator: DocsSidebarSeparator },
      }}
      {...baseOptions({ wordmarkClassName: 'h-7 w-auto text-(--slide-text)' })}
    >
      <Banner
        changeLayout={false}
        height="var(--fd-banner-height)"
        className="fixed left-0 right-(--removed-body-scroll-bar-size,0) z-30 border-b text-fd-foreground on-root:scroll-pt-(--fd-banner-height) on-root:[--fd-banner-height:5.75rem] min-[23rem]:on-root:[--fd-banner-height:4.5rem] min-[35rem]:on-root:[--fd-banner-height:3.5rem] lg:on-root:[--fd-banner-height:2.5rem]"
      >
        {ISOLATED ? (
          <p>Internal documentation. No downloads are available for this environment.</p>
        ) : (
          <p className="text-balance">
            These docs cover the upcoming OpenKnowledge v1 release. Current desktop downloads are v0
            {' — '}
            <a
              href="https://github.com/inkeep/openknowledge/tree/v0/docs/content"
              className="underline underline-offset-2 hover:decoration-2 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              view v0 docs &amp; source on GitHub
            </a>
          </p>
        )}
      </Banner>
      {children}
    </DocsLayout>
  );
}
