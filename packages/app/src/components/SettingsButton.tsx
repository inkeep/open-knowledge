import { Trans } from '@lingui/react/macro';
import { Settings } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';

export function SettingsButton({ onOpen }: { onOpen: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="size-7 hover:bg-accent text-muted-foreground pointer-coarse:size-10"
            data-testid="header-settings-button"
            onClick={onOpen}
          />
        }
      >
        <Settings className="size-4" />
        <span className="sr-only">
          <Trans>Settings</Trans>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <Trans>Settings</Trans>
      </TooltipContent>
    </Tooltip>
  );
}
