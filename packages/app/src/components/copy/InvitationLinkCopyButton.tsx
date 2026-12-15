import { useLingui } from '@lingui/react/macro';
import { CopyLabelButton } from './CopyLabelButton';
import { useCopyAction } from './use-copy';

export function InvitationLinkCopyButton({
  email,
  invitationUrl,
}: {
  readonly email: string;
  readonly invitationUrl: string;
}) {
  const { t } = useLingui();
  const copyLink = useCopyAction(invitationUrl);
  return (
    <CopyLabelButton
      action={copyLink}
      label={t`Copy link`}
      aria-label={t`Copy link for ${email}`}
      size="xs"
      glyph="link"
    />
  );
}
