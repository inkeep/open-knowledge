import { TERMINAL_CLIS, type TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { Trans, useLingui } from '@lingui/react/macro';
import { CheckIcon, ChevronDownIcon, PlusIcon, SquareTerminalIcon } from 'lucide-react';
import { TargetIcon } from '@/components/handoff/OpenInAgentMenuItem';
import { cliIconTargetId, VISIBLE_CLIS } from '@/components/handoff/terminal-cli-display';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import type { NewSessionChoice } from '@/lib/new-session-choice';
import { cn } from '@/lib/utils';

interface TerminalNewChatButtonProps {
  readonly selected: NewSessionChoice;
  readonly onLaunchSelected: () => void;
  readonly showClis: boolean;
  readonly onPickCli: (cli: TerminalCli) => void;
  readonly onPickTerminal: () => void;
  readonly visibleClis?: readonly TerminalCli[];
  readonly className?: string;
  readonly presentation?: 'toolbar' | 'panel';
}

export function TerminalNewChatButton({
  selected,
  onLaunchSelected,
  showClis,
  onPickCli,
  onPickTerminal,
  visibleClis = VISIBLE_CLIS,
  className,
  presentation = 'toolbar',
}: TerminalNewChatButtonProps) {
  const { t } = useLingui();
  const primaryLabel =
    selected.kind === 'terminal'
      ? t`New terminal`
      : selected.kind === 'cli'
        ? t`New ${TERMINAL_CLIS[selected.cli].displayName} chat`
        : selected.agent !== null
          ? t`New chat`
          : t`Start an agent`;
  const cliIcon = (className: string) =>
    selected.kind === 'cli' ? (
      <TargetIcon id={cliIconTargetId(selected.cli)} className={className} aria-hidden="true" />
    ) : null;

  if (presentation === 'panel') {
    return (
      <Button
        type="button"
        variant="default"
        className={cn('w-full min-w-0 gap-1.5', className)}
        aria-label={primaryLabel}
        data-testid="terminal-new-chat"
        onClick={onLaunchSelected}
      >
        {cliIcon('size-4')}
        <span className="truncate">{primaryLabel}</span>
      </Button>
    );
  }

  return (
    <div className={cn('flex shrink-0 items-center', className)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label={primaryLabel}
              data-testid="terminal-new-chat"
              className={cn(
                'cursor-pointer gap-0.5 px-1.5 text-muted-foreground hover:text-foreground',
                showClis && 'rounded-r-none',
              )}
              onClick={onLaunchSelected}
            />
          }
        >
          {cliIcon('size-3.5')}
          <PlusIcon aria-hidden="true" className="size-3" />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {primaryLabel}
        </TooltipContent>
      </Tooltip>
      {showClis ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t`Choose what a new tab starts`}
                data-testid="terminal-new-chat-menu"
                className="cursor-pointer rounded-s-none text-muted-foreground hover:text-foreground"
              />
            }
          >
            <ChevronDownIcon aria-hidden="true" className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-(--anchor-width) min-w-[200px]">
            <DropdownMenuGroup aria-label={t`Terminal`}>
              <DropdownMenuLabel>
                <Trans>Terminal</Trans>
              </DropdownMenuLabel>
              {visibleClis.map((cli) => {
                const { displayName: name } = TERMINAL_CLIS[cli];
                const isSelected = selected.kind === 'cli' && selected.cli === cli;
                return (
                  <DropdownMenuItem
                    key={cli}
                    onClick={() => onPickCli(cli)}
                    data-testid={`terminal-new-chat-cli-${cli}`}
                    aria-label={t`${name} CLI`}
                    aria-current={isSelected ? 'true' : undefined}
                  >
                    <TargetIcon id={cliIconTargetId(cli)} className="size-4" aria-hidden="true" />
                    <span className="flex-1">{name}</span>
                    {isSelected ? (
                      <CheckIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                    ) : null}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuItem
                onClick={onPickTerminal}
                data-testid="terminal-new-chat-terminal"
                aria-current={selected.kind === 'terminal' ? 'true' : undefined}
              >
                <SquareTerminalIcon aria-hidden="true" className="size-4" />
                <span className="flex-1">
                  <Trans>Terminal</Trans>
                </span>
                {selected.kind === 'terminal' ? (
                  <CheckIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                ) : null}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
