import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import { DOCS_URL } from './social-links';

const site = ISOLATED_PROFILE?.siteOrigin ?? 'https://openknowledge.com';

export const CLOUD_LINKS = {
  termsOfService: `${site}/legal/self-serve-terms`,
  privacyPolicy: `${site}/legal/privacy-policy`,
  comparePlans: `${site}/pricing`,
  talkToSales: 'mailto:sales@openknowledge.com',
  accountDeletion: `${DOCS_URL}/features/account-deletion`,
  detailedDiagnostics: `${DOCS_URL}/features/cloud-brains#detailed-diagnostics-in-the-browser`,
} as const;
