import { useLingui } from '@lingui/react/macro';
import { SettingsIcon } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { openBrainSettingsPanel } from './brain-settings-panel-store';

export function BrainSettingsLink() {
  const { t } = useLingui();
  const label = t`Brain settings`;
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label}
        render={<Button variant="ghost" size="icon-sm" onClick={() => openBrainSettingsPanel()} />}
      >
        <SettingsIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
