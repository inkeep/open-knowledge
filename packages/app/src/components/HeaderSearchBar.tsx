import { incrementJsxRenderFailure } from '@inkeep/openknowledge-core/metrics/parse-health';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { Search } from 'lucide-react';
import type { ErrorInfo } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import { usePhoneLayout } from '@/hooks/use-phone-layout';
import { formatShortcut, primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { messageText, namedMessage } from '@/lib/named-message';
import { cn } from '@/lib/utils';

interface HeaderSearchBarProps {
  onClick: () => void;
  onIntent?: () => void;
  brainName?: string | null;
  iconOnly?: boolean;
  compact?: boolean;
  className?: string;
}

export function onPillRenderError(error: unknown, info: ErrorInfo): void {
  const err = error instanceof Error ? error : new Error(String(error));
  console.warn(
    JSON.stringify({
      event: 'jsx-render-failure',
      component: 'headerSearchPill',
      rawComponentName: 'headerSearchPill',
      error: String(err),
      stack: info.componentStack,
    }),
  );
  incrementJsxRenderFailure('headerSearchPill');
}

export function HeaderSearchBar({
  onClick,
  onIntent,
  brainName = null,
  iconOnly: iconOnlyForRoom = false,
  compact = false,
  className,
}: HeaderSearchBarProps) {
  const { t, i18n } = useLingui();
  const phone = usePhoneLayout();
  const coarse = useCoarsePointer();
  const iconOnly = iconOnlyForRoom || phone;
  const named =
    brainName === null ? null : namedMessage(msg({ message: 'Search {brainName}' }), { brainName });
  const label = named === null ? t`Search` : messageText(named, i18n._.bind(i18n));
  const shortcut = formatShortcut('command-palette');
  return (
    <Tooltip disabled={!iconOnly} disableHoverablePopup>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size={iconOnly ? 'icon-sm' : 'sm'}
            onClick={onClick}
            onPointerEnter={onIntent}
            onFocus={onIntent}
            aria-label={label}
            aria-keyshortcuts={`${primaryModifierKey()}+K`}
            data-telemetry-event="ok.app_header.search.click"
            className={cn(
              iconOnly
                ? 'shrink-0 text-muted-foreground'
                : 'w-64 min-w-22 max-w-full shrink justify-start gap-2 bg-foreground/5 font-normal text-desk-muted-foreground hover:bg-foreground/10 dark:[@media(any-hover:hover)]:[&:hover]:bg-foreground/10!',
              className,
            )}
          />
        }
      >
        <Search aria-hidden="true" />
        {iconOnly ? null : (
          <>
            <span className="min-w-0 flex-1 truncate text-start **:data-[slot=entity-name]:font-semibold">
              {named === null ? label : named.rich}
            </span>
            {compact ? null : (
              <Kbd
                aria-hidden="true"
                className={cn(
                  'bg-transparent text-inherit',
                  coarse && 'not-any-pointer-fine:hidden',
                )}
              >
                {shortcut}
              </Kbd>
            )}
          </>
        )}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        <Kbd className="text-foreground/70">{shortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}
