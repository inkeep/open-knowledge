import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useSyncExternalStore } from 'react';
import { PANE_ICON, PANE_LABEL } from '@/components/pane-icons';
import { Button } from '@/components/ui/base-button';
import { Separator } from '@/components/ui/base-separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { usePhoneLayout } from '@/hooks/use-phone-layout';
import { AGENT_SETUP_SHORTCUT, useOffersAgentSetup } from '@/lib/acp/agent-setup';
import {
  formatShortcut,
  formatShortcutLabel,
  type KeyboardShortcutId,
} from '@/lib/keyboard-shortcuts';
import { type PaneId, paneVisibilityStore } from '@/lib/pane-visibility-store';
import { cn } from '@/lib/utils';

type HeaderPaneButtonState = {
  readonly pane: PaneId;
  readonly pressed: boolean;
};

const PANE_ORDER = ['editor', 'terminal', 'agents'] as const satisfies readonly PaneId[];

type _PaneOrderDrift = Exclude<PaneId, (typeof PANE_ORDER)[number]>;
const _paneOrderDriftGuard: [_PaneOrderDrift] extends [never]
  ? true
  : ['PANE_ORDER is missing a PaneId', _PaneOrderDrift] = true;
void _paneOrderDriftGuard;

const PANE_SHORTCUT: Record<PaneId, KeyboardShortcutId | null> = {
  editor: null,
  agents: 'toggle-agent-panel',
  terminal: 'toggle-terminal-panel',
};

const PANES_NAMED_IN_TEXT: ReadonlySet<PaneId> = new Set(['agents']);

const HIGH_CONTRAST_OUTLINE_CLASSES =
  'outline-current -outline-offset-2 forced-colors:outline-solid forced-colors:outline-2 contrast-more:outline-solid contrast-more:outline-2';

const PRESSED_CLASSES = cn(
  'bg-primary/10 text-foreground hover:bg-primary/15 hover:text-foreground [&_svg]:text-primary',
  HIGH_CONTRAST_OUTLINE_CLASSES,
);

const SWITCHER_TRACK_CLASSES = '-m-0.5 rounded-[10px] bg-foreground/5 p-0.5';

const SWITCHER_SHOWN_CLASSES = cn(
  'bg-background text-foreground shadow-sm hover:bg-background hover:text-foreground dark:bg-foreground/15',
  HIGH_CONTRAST_OUTLINE_CLASSES,
);

function useHeaderPaneButtonStates(): readonly HeaderPaneButtonState[] {
  const snapshot = useSyncExternalStore(
    paneVisibilityStore.subscribe,
    paneVisibilityStore.getSnapshot,
    paneVisibilityStore.getSnapshot,
  );
  const buttons = PANE_ORDER.flatMap((pane) => {
    const visibility = snapshot[pane];
    if (visibility === null) return [];
    return [{ pane, pressed: visibility.onScreen }];
  });
  const onlyTheEditor = buttons.length === 1 && buttons[0].pane === 'editor';
  return onlyTheEditor ? [] : buttons;
}

export function useHeaderPaneButtonSet(): readonly PaneId[] {
  return useHeaderPaneButtonStates().map(({ pane }) => pane);
}

function useOnePaneAtATime(): boolean {
  return useSyncExternalStore(
    paneVisibilityStore.subscribe,
    paneVisibilityStore.isExclusive,
    paneVisibilityStore.isExclusive,
  );
}

function pressedLook(pressed: boolean, switcher: boolean): string | false {
  if (switcher) return pressed && SWITCHER_SHOWN_CLASSES;
  return pressed && PRESSED_CLASSES;
}

function HeaderPaneButton({
  pane,
  pressed,
  switcher,
  compact,
  shortcutId,
  onPress,
}: HeaderPaneButtonState & {
  readonly switcher: boolean;
  readonly compact: boolean;
  readonly shortcutId: KeyboardShortcutId | null;
  readonly onPress: () => void;
}) {
  const { t } = useLingui();
  const showsText = !compact && !switcher && PANES_NAMED_IN_TEXT.has(pane);
  const name = t(PANE_LABEL[pane]);
  const Icon = PANE_ICON[pane];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size={showsText ? 'sm' : 'icon-sm'}
            aria-label={name}
            aria-pressed={pressed}
            data-testid={`header-pane-button-${pane}`}
            data-header-pane-button={pane}
            onClick={(event) => {
              const button = event.currentTarget;
              if (pressed && switcher) return;
              onPress();
              if (pressed) queueMicrotask(() => button.focus());
            }}
            className={cn('text-muted-foreground', pressedLook(pressed, switcher))}
          />
        }
      >
        <Icon aria-hidden="true" className="size-4" />
        {showsText ? <span>{name}</span> : null}
      </TooltipTrigger>
      <TooltipContent>
        <span>{name}</span>
        {shortcutId === null ? null : (
          <>
            {' '}
            <Kbd aria-label={formatShortcutLabel(shortcutId)}>{formatShortcut(shortcutId)}</Kbd>
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function HeaderPaneButtonGroup({
  switcher,
  children,
}: {
  readonly switcher: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className="flex shrink-0 items-center gap-1" data-testid="header-pane-buttons">
      <Separator
        orientation="vertical"
        data-testid="header-pane-divider"
        className="mx-1 h-4 data-vertical:self-center"
      />
      {/* biome-ignore lint/a11y/useSemanticElements: a cluster of pane toggles is not a form-control set; <fieldset> would impose form chrome, and ButtonGroup squares the pressed tint. */}
      <div
        role="group"
        aria-label={t`Panels`}
        data-pane-switcher={switcher ? '' : undefined}
        className={cn('flex items-center gap-0.5', switcher && SWITCHER_TRACK_CLASSES)}
      >
        {children}
      </div>
    </div>
  );
}

export function HeaderPaneButtons({ compact = false }: { readonly compact?: boolean }) {
  const buttons = useHeaderPaneButtonStates();
  const offersAgentSetup = useOffersAgentSetup();
  const switcher = useOnePaneAtATime();
  const phone = usePhoneLayout();
  if (buttons.length === 0) return null;

  const agents = buttons.find(({ pane }) => pane === 'agents');
  const terminalOffered = buttons.some(({ pane }) => pane === 'terminal');
  if (switcher && phone && agents !== undefined && !terminalOffered) {
    return (
      <HeaderPaneButtonGroup switcher={false}>
        <HeaderPaneButton
          key="agents"
          pane="agents"
          pressed={agents.pressed}
          switcher={false}
          compact
          shortcutId={offersAgentSetup ? AGENT_SETUP_SHORTCUT : PANE_SHORTCUT.agents}
          onPress={() => paneVisibilityStore.request('agents', !agents.pressed, 'user')}
        />
      </HeaderPaneButtonGroup>
    );
  }

  return (
    <HeaderPaneButtonGroup switcher={switcher}>
      {buttons.map(({ pane, pressed }) => (
        <HeaderPaneButton
          key={pane}
          pane={pane}
          pressed={pressed}
          switcher={switcher}
          compact={compact}
          shortcutId={
            pane === 'agents' && offersAgentSetup ? AGENT_SETUP_SHORTCUT : PANE_SHORTCUT[pane]
          }
          onPress={() => paneVisibilityStore.request(pane, !pressed, 'user')}
        />
      ))}
    </HeaderPaneButtonGroup>
  );
}

interface HomePaneToggle {
  readonly pressed: boolean;
  readonly onPress: () => void;
}

export function HeaderHomePaneButtons({
  agents,
  terminal,
  compact,
}: {
  readonly agents: HomePaneToggle & { readonly shortcutId: KeyboardShortcutId };
  readonly terminal: HomePaneToggle | null;
  readonly compact: boolean;
}) {
  return (
    <HeaderPaneButtonGroup switcher={false}>
      {terminal === null ? null : (
        <HeaderPaneButton
          pane="terminal"
          pressed={terminal.pressed}
          switcher={false}
          compact={compact}
          shortcutId={PANE_SHORTCUT.terminal}
          onPress={terminal.onPress}
        />
      )}
      <HeaderPaneButton
        pane="agents"
        pressed={agents.pressed}
        switcher={false}
        compact={compact}
        shortcutId={agents.shortcutId}
        onPress={agents.onPress}
      />
    </HeaderPaneButtonGroup>
  );
}
