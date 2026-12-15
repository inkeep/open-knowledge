import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { BRAIN_DESCRIPTION_RULE, descriptionIssue } from '@/settings/kit/brain-name';
import { operationTextRule } from '@/settings/kit/operation-rule';

const DESCRIPTION_RULES = {
  brain: BRAIN_DESCRIPTION_RULE,
  workspace: operationTextRule(publicApiContract.workspaces.update, 'description'),
} as const;

export function useDescriptionField(subject: keyof typeof DESCRIPTION_RULES, value: string) {
  const { t } = useLingui();
  return {
    value,
    shownValue: value === '' ? t`No description` : undefined,
    kind: 'paragraph' as const,
    editLabel: t`Edit description`,
    rule: DESCRIPTION_RULES[subject],
    issueMessage: descriptionIssue,
    intent: (typed: string) => ({ description: typed }),
    confirmation: (typed: string) => (typed === '' ? t`Description removed` : t`Description saved`),
    fieldDescription:
      subject === 'brain'
        ? t`Tells people and agents what this brain holds`
        : t`Tells people and agents what this workspace is for`,
  };
}
