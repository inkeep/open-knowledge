import { useLingui } from '@lingui/react/macro';
import { BRAIN_NAME_RULE, brainNameIssue } from '@/settings/kit/brain-name';

export function useBrainNameField() {
  const { t } = useLingui();
  return {
    editLabel: t`Edit name`,
    rule: BRAIN_NAME_RULE,
    issueMessage: brainNameIssue,
    confirmation: (shown: string) => t`Name set to ${shown}`,
    failureWords: {
      refused: t`You don't have permission to change this brain's details.`,
      hidden: t`This brain is unavailable. Reload the page.`,
      unconfirmed: t`Couldn't confirm the change. Check the brain's details before trying again.`,
      failed: t`Couldn't save the changes. Try again.`,
    },
  };
}
