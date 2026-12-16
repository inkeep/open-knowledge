import { DOCS_URL } from './social-links';

export const CLOUD_LINKS = {
  termsOfService: 'https://openknowledge.com/legal/self-serve-terms',
  privacyPolicy: 'https://openknowledge.com/legal/privacy-policy',
  comparePlans: 'https://openknowledge.com/pricing',
  talkToSales: 'mailto:sales@openknowledge.com',
  accountDeletion: `${DOCS_URL}/features/account-deletion`,
  detailedDiagnostics: `${DOCS_URL}/features/cloud-brains#detailed-diagnostics-in-the-browser`,
} as const;
