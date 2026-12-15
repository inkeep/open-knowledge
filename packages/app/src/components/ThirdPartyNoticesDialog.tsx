import { Trans } from '@lingui/react/macro';
import type { RefObject } from 'react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { TextLink } from '@/components/ui/text-link';
import { GITHUB_REPO_URL } from '@/lib/social-links';

const BRAIN_ICON_URL = 'https://thenounproject.com/icon/brain-8234764/';
const CC_BY_3_URL = 'https://creativecommons.org/licenses/by/3.0/';
const THIRD_PARTY_NOTICES_URL = `${GITHUB_REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md`;

export function ThirdPartyNoticesDialog({
  open,
  onOpenChange,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>
            <Trans>Third-party notices</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>OpenKnowledge includes work by these creators.</Trans>
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-3">
            <p>
              <Trans>
                The brain icon is based on{' '}
                <TextLink href={BRAIN_ICON_URL} external>
                  “Brain”
                </TextLink>{' '}
                by Edy Susanto from Noun Project, licensed under{' '}
                <TextLink href={CC_BY_3_URL} external>
                  CC BY 3.0
                </TextLink>
                .
              </Trans>
            </p>
            <p>
              <TextLink href={THIRD_PARTY_NOTICES_URL} external>
                <Trans>All third-party notices</Trans>
              </TextLink>
            </p>
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
