import { ISOLATED_PROFILE } from './isolated-profile.ts';

export const CLOUD_BASE_URL = ISOLATED_PROFILE?.cloudOrigin ?? 'https://app.openknowledge.com';
export const DOCS_BASE_URL =
  `${ISOLATED_PROFILE?.siteOrigin ?? 'https://openknowledge.com'}/docs` as const;
export const INTAKE_BASE_URL = ISOLATED_PROFILE?.siteOrigin ?? 'https://openknowledge.ai';
