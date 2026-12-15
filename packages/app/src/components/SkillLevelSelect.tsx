import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { machineSkillsHidden } from '@/lib/device-skills';
import { SKILL_SCOPE_ORDER, useSkillScopeLabels } from '@/lib/skill-scope';
import { useAnchoredPageActionPopup } from './page-action-interaction';

export function SkillLevelSelect({
  value,
  onRequestMove,
  disabled,
}: {
  value: SkillScope;
  onRequestMove: (next: SkillScope) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const scopeLabels = useSkillScopeLabels();
  const machineHidden = machineSkillsHidden();
  const popup = useAnchoredPageActionPopup();
  if (machineHidden) return null;
  const levelChoices = SKILL_SCOPE_ORDER.map((scope) => ({
    value: scope,
    label: scopeLabels[scope],
  }));
  return (
    <Select
      onOpenChange={popup.onOpenChange}
      onOpenChangeComplete={popup.onOpenChangeComplete}
      value={value}
      items={levelChoices}
      onValueChange={(next) => {
        if (next !== null && next !== value) onRequestMove(next);
      }}
      disabled={disabled}
    >
      <SelectTrigger
        size="sm"
        aria-label={t`Level`}
        data-testid="skill-level-select"
        className="w-auto gap-1 text-xs font-mono uppercase"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectGroup>
          <SelectLabel>
            <Trans>Level</Trans>
          </SelectLabel>
          {levelChoices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
