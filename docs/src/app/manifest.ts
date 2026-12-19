import type { MetadataRoute } from 'next';
import { SITE_DESCRIPTION, SITE_NAME } from '@/lib/site';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: SITE_NAME,
    short_name: SITE_NAME,
    description: SITE_DESCRIPTION,
    start_url: '/docs',
    display: 'browser',
    background_color: '#faf8f5',
    theme_color: '#3784ff',
    icons: [
      {
        src: '/ok-logo.png',
        sizes: '560x560',
        type: 'image/png',
      },
    ],
  };
}
