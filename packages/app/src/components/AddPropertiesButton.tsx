import { Trans, useLingui } from '@lingui/react/macro';
import { ListPlus } from 'lucide-react';
import {
  HeldTooltipLabel,
  heldControlProps,
  useWriteHoldNotice,
} from '@/components/BrainOpenStatus';
import { Button } from '@/components/ui/base-button.tsx';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { cn } from '@/lib/utils';

export function AddPropertiesButton({
  onAddProperty,
  className,
  menu = false,
}: {
  onAddProperty: () => void;
  className?: string;
  menu?: boolean;
}) {
  const { t } = useLingui();
  const hold = useWriteHoldNotice('edit');
  const label = t`Add properties`;
  if (menu) {
    return (
      <DropdownMenuItem
        onClick={() => {
          if (hold === null) onAddProperty();
        }}
        closeOnClick={hold === null}
        aria-label={label}
        aria-disabled={hold === null ? undefined : true}
        aria-describedby={hold?.reasonId}
        className={cn(hold !== null && 'items-start')}
      >
        <ListPlus aria-hidden="true" className={cn(hold !== null && 'opacity-50')} />
        <span className="flex flex-col gap-0.5">
          <span className={cn(hold !== null && 'opacity-50')}>{label}</span>
          {hold !== null && (
            <span id={hold.reasonId} className="text-xs text-muted-foreground">
              {hold.reason}
            </span>
          )}
        </span>
      </DropdownMenuItem>
    );
  }
  return (
    <Tooltip>
      {hold !== null && (
        <span id={hold.reasonId} hidden>
          {hold.reason}
        </span>
      )}
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            {...heldControlProps(hold)}
            onClick={() => {
              if (hold === null) onAddProperty();
            }}
            data-testid="add-properties-button"
            className={cn('relative aria-disabled:opacity-50', className)}
          />
        }
      >
        <ListPlus />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {hold !== null ? (
          <HeldTooltipLabel hold={hold}>
            <Trans>Add properties</Trans>
          </HeldTooltipLabel>
        ) : (
          <span>
            <Trans>Add properties</Trans>
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
