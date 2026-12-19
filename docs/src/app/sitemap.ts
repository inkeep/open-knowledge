import type { MetadataRoute } from 'next';
import { BRAND_ROUTE } from '@/lib/brand-assets';
import { getChangelogSource, getReleasePages } from '@/lib/changelog-source';
import { DOWNLOAD_PAGE_HREF } from '@/lib/download-targets';
import { CHANGELOG_ROUTE, ISOLATED, SITE_URL } from '@/lib/site';
import { source } from '@/lib/source';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (ISOLATED) return [];
  const docPages = source.getPages().map((page) => ({
    url: `${SITE_URL}${page.url}`,
    changeFrequency: 'weekly' as const,
    priority: 0.7,
  }));

  const changelogSource = await getChangelogSource();
  const releasePages = getReleasePages(changelogSource).map((page) => ({
    url: `${SITE_URL}${page.url}`,
    changeFrequency: 'monthly' as const,
    priority: 0.5,
  }));

  return [
    { url: SITE_URL, changeFrequency: 'weekly', priority: 1.0 },
    { url: DOWNLOAD_PAGE_HREF, changeFrequency: 'weekly', priority: 0.9 },
    { url: `${SITE_URL}/pricing`, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${SITE_URL}/launch-week`, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${SITE_URL}${CHANGELOG_ROUTE}`, changeFrequency: 'weekly', priority: 0.6 },
    ...releasePages,
    { url: `${SITE_URL}${BRAND_ROUTE}`, changeFrequency: 'monthly', priority: 0.4 },
    ...docPages,
  ];
}
