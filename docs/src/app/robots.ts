import type { MetadataRoute } from 'next';
import { ISOLATED, SITE_URL } from '@/lib/site';

export default function robots(): MetadataRoute.Robots {
  if (ISOLATED) return { rules: { userAgent: '*', disallow: '/' } };
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/d/'],
      },
    ],
    sitemap: [
      `${SITE_URL}/sitemap.xml`,
      `${SITE_URL}/blog/sitemap.xml`,
      `${SITE_URL}/team/sitemap.xml`,
      `${SITE_URL}/legal/sitemap.xml`,
    ],
  };
}
