import { Trans } from '@lingui/react/macro';
import { MailLink } from '@/components/MailLink';
import { SUPPORT_EMAIL } from '@/lib/bug-report-support';

export function RestoringSupport() {
  const supportEmail = <MailLink address={SUPPORT_EMAIL} />;
  return <Trans>If everything isn't back soon, contact {supportEmail}.</Trans>;
}
