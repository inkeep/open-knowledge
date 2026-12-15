import type { ComponentProps, FC } from 'react';
import {
  HeldTooltipLabel,
  heldControlProps,
  type WriteHoldNotice,
} from '@/components/BrainOpenStatus';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import {
  formatShortcut,
  formatShortcutLabel,
  type KeyboardShortcutId,
} from '@/lib/keyboard-shortcuts';
import { cn } from '@/lib/utils';

export interface SidebarToolbarButtonProps extends ComponentProps<typeof Button> {
  icon: FC<ComponentProps<'svg'>>;
  label: string;
  shortcutId?: KeyboardShortcutId;
  hold?: WriteHoldNotice | null;
}

const ToolbarTooltipContent: FC<
  Pick<SidebarToolbarButtonProps, 'label' | 'shortcutId'> & { hold: WriteHoldNotice | null }
> = ({ label, shortcutId, hold }) => {
  return (
    <TooltipContent>
      <HeldTooltipLabel hold={hold}>
        <span>{label}</span>
        {shortcutId ? (
          <>
            {' '}
            <Kbd aria-label={formatShortcutLabel(shortcutId)}>{formatShortcut(shortcutId)}</Kbd>
          </>
        ) : null}
      </HeldTooltipLabel>
    </TooltipContent>
  );
};

export const SidebarToolbarButton: FC<SidebarToolbarButtonProps> = ({
  icon: Icon,
  label,
  shortcutId,
  hold = null,
  onClick,
  className,
  ...props
}) => {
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
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            {...heldControlProps(hold)}
            className={cn('aria-disabled:opacity-50', className)}
            onClick={hold === null ? onClick : undefined}
            {...props}
          />
        }
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <ToolbarTooltipContent label={label} shortcutId={shortcutId} hold={hold} />
    </Tooltip>
  );
};
