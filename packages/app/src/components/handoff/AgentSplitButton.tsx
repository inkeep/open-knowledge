import {
  type HandoffTarget,
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight, Check, ChevronDown, SlidersHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { DesktopAppName } from '@/components/handoff/agent-launcher-labels';
import type { UnavailableTerminals } from '@/components/handoff/launcher/use-clis-without-terminal';
import { TargetIcon } from '@/components/handoff/OpenInAgentMenuItem';
import { cliIconTargetId } from '@/components/handoff/terminal-cli-display';
import { Button } from '@/components/ui/base-button';
import { ButtonGroup } from '@/components/ui/base-button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { cn } from '@/lib/utils';

export interface TerminalCliRow {
  readonly cli: TerminalCli;
  readonly label: ReactNode;
  readonly ariaLabel: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}

export interface ThreadAgentRow {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly iconUrl?: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}

export interface AgentSplitButtonTestIds {
  group?: string;
  primary: string;
  trigger: string;
  menu: string;
  option: (id: HandoffTarget) => string;
  terminal: string | ((cli: TerminalCli) => string);
  threadAgent?: (key: string) => string;
  settings?: string;
}

export function AgentSplitButton({
  primary,
  onPrimary,
  primaryDisabled = false,
  primaryBusy = false,
  enabledTargets,
  selectedTargetId,
  onSelectTarget,
  threadAgents,
  onOpenSettings,
  terminals,
  unavailableTerminals,
  menuEmptyState,
  onMenuOpenChange,
  menuAttributes,
  className,
  primaryClassName,
  triggerAriaLabel,
  testIds,
}: {
  primary: ReactNode;
  onPrimary: () => void;
  primaryDisabled?: boolean;
  primaryBusy?: boolean;
  enabledTargets: readonly TargetData[];
  selectedTargetId: HandoffTarget | null;
  onSelectTarget: (target: TargetData) => void;
  terminals?: readonly TerminalCliRow[];
  unavailableTerminals?: UnavailableTerminals;
  threadAgents?: readonly ThreadAgentRow[];
  onOpenSettings?: () => void;
  menuEmptyState?: ReactNode;
  onMenuOpenChange?: (open: boolean) => void;
  menuAttributes?: Readonly<{ 'data-composer-portal'?: string }>;
  className?: string;
  primaryClassName?: string;
  triggerAriaLabel: string;
  testIds: AgentSplitButtonTestIds;
}) {
  const { t } = useLingui();
  const showDesktop = enabledTargets.length > 0;
  const cliRows = terminals && terminals.length > 0 ? terminals : null;
  const unavailableClis = unavailableTerminals?.clis ?? [];
  const showTerminal = cliRows != null || unavailableClis.length > 0;
  const unavailableRowName = (cli: TerminalCli): string =>
    unavailableTerminals?.reason === 'no-terminal-on-computer'
      ? t`${TERMINAL_CLIS[cli].displayName} CLI, terminal unavailable on this computer`
      : t`${TERMINAL_CLIS[cli].displayName} CLI, needs a synced folder`;
  const hasOptions = showDesktop || showTerminal;
  const showThreadAgents = threadAgents !== undefined && threadAgents.length > 0;
  const terminalTestId = (cli: TerminalCli): string =>
    typeof testIds.terminal === 'function' ? testIds.terminal(cli) : testIds.terminal;

  return (
    <ButtonGroup className={className} data-testid={testIds.group}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={cn('gap-1.5 text-[13.5px]', primaryClassName)}
        disabled={primaryDisabled}
        aria-busy={primaryBusy || undefined}
        aria-disabled={primaryBusy || undefined}
        onClick={onPrimary}
        data-testid={testIds.primary}
      >
        {primary}
      </Button>
      <DropdownMenu modal={false} onOpenChange={onMenuOpenChange}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={triggerAriaLabel}
              data-testid={testIds.trigger}
            />
          }
        >
          <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-80 w-max min-w-[200px] max-w-96"
          data-testid={testIds.menu}
          {...menuAttributes}
        >
          {showThreadAgents ? (
            <>
              <DropdownMenuGroup aria-label={t`In app`}>
                <DropdownMenuLabel>
                  <Trans>In app</Trans>
                </DropdownMenuLabel>
                {threadAgents?.map((row) => (
                  <DropdownMenuItem
                    key={row.key}
                    onClick={row.onSelect}
                    data-testid={testIds.threadAgent?.(row.key)}
                    aria-current={row.selected ? 'true' : undefined}
                  >
                    <RegisteredAgentIcon
                      agentId={row.id}
                      iconUrl={row.iconUrl}
                      className="size-4"
                    />
                    <span className="flex-1 truncate">{row.name}</span>
                    {row.selected ? (
                      <Check aria-hidden="true" className="size-4 text-muted-foreground" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
              {hasOptions ? <DropdownMenuSeparator /> : null}
            </>
          ) : null}
          {hasOptions ? (
            <>
              {showTerminal ? (
                <DropdownMenuGroup aria-label={t`Terminal`}>
                  <DropdownMenuLabel>
                    <Trans>Terminal</Trans>
                  </DropdownMenuLabel>
                  {cliRows?.map((row) => (
                    <DropdownMenuItem
                      key={row.cli}
                      onClick={row.onSelect}
                      data-testid={terminalTestId(row.cli)}
                      aria-label={row.ariaLabel}
                    >
                      <TargetIcon
                        id={cliIconTargetId(row.cli)}
                        className="size-4"
                        aria-hidden="true"
                      />
                      <span className="flex-1">{row.label}</span>
                      {row.selected ? (
                        <Check aria-hidden="true" className="size-4 text-muted-foreground" />
                      ) : null}
                    </DropdownMenuItem>
                  ))}
                  {unavailableClis.map((cli) => (
                    <DropdownMenuItem
                      key={cli}
                      aria-disabled="true"
                      closeOnClick={false}
                      className="aria-disabled:opacity-100"
                      data-testid={terminalTestId(cli)}
                      aria-label={unavailableRowName(cli)}
                    >
                      <TargetIcon
                        id={cliIconTargetId(cli)}
                        className="size-4 opacity-50"
                        aria-hidden="true"
                      />
                      <span className="flex-1 opacity-50">{TERMINAL_CLIS[cli].displayName}</span>
                      <span className="whitespace-nowrap text-muted-foreground text-xs">
                        {unavailableTerminals?.reason === 'no-terminal-on-computer' ? (
                          <Trans>Unavailable on this computer</Trans>
                        ) : (
                          <Trans>Needs a synced folder</Trans>
                        )}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              ) : null}
              {showDesktop ? (
                <>
                  {showTerminal ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuGroup aria-label={t`External apps`}>
                    <DropdownMenuLabel className="flex items-center gap-1.5">
                      <Trans>External apps</Trans>
                      <ArrowUpRight aria-hidden="true" className="size-3" />
                    </DropdownMenuLabel>
                    {enabledTargets.map((target) => (
                      <DropdownMenuItem
                        key={target.id}
                        onClick={() => onSelectTarget(target)}
                        data-testid={testIds.option(target.id)}
                      >
                        <TargetIcon id={target.id} aria-hidden="true" className="size-4" />
                        <span className="flex-1">
                          <DesktopAppName displayName={target.displayName} />
                        </span>
                        {selectedTargetId === target.id ? (
                          <Check aria-hidden="true" className="size-4 text-muted-foreground" />
                        ) : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </>
              ) : null}
            </>
          ) : null}
          {!showThreadAgents && !hasOptions ? menuEmptyState : null}
          {onOpenSettings === undefined ? null : (
            <>
              {showThreadAgents || hasOptions ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem onClick={onOpenSettings} data-testid={testIds.settings}>
                <SlidersHorizontal aria-hidden="true" className="size-4 text-muted-foreground" />
                <span className="flex-1">
                  <Trans>Configure agents</Trans>
                </span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}
