import {
  type CommandContext,
  type ContextualTargetKind,
  commandAdmitsTargetKind,
  commandAvailabilitySpecById,
  evaluateCommandAvailability,
  evaluateCommandEnabled,
} from '@inkeep/openknowledge-core/commands/command-identity';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { brainKey } from '@inkeep/openknowledge-core/names';
import type { RecentBrainEntry } from '@inkeep/openknowledge-core/shell-bridge';
import { useLingui } from '@lingui/react/macro';
import { type ComponentProps, type ReactNode, useRef, useState } from 'react';
import { shouldShowAppMenubar } from '@/components/app-menubar-gate';
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from '@/components/ui/base-menubar';
import { useDocumentAccess } from '@/editor/document-access';
import { useHasLocalFs } from '@/lib/brain-capabilities';
import type { OkDesktopBridge, OkMenuUiDispatchRequest } from '@/lib/desktop-bridge-types';
import { useStoreOwnsDocIdentity } from '@/lib/doc-identity-capability-store';
import { runWithToast } from '@/lib/error-state';
import { duplicateUnavailableHint, duplicateUnavailableMessage } from '@/lib/file-op-gating';
import { performEditHistory } from '@/lib/file-op-shortcut';
import { useFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { useNativeMenuSnapshot } from '@/lib/native-menu-snapshot';
import { openDocInNoteWindow } from '@/lib/open-note-window';
import { aboutAppLabel, revealInFileManagerLabel } from '@/lib/platform-labels';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { useSyncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useTerminalAvailable, useViewMenuState } from '@/lib/view-menu-state-store';

const DUPLICATE_AVAILABILITY = commandAvailabilitySpecById('duplicate');
const OPEN_FILE_AVAILABILITY = commandAvailabilitySpecById('open-file');
const CLOSE_TAB_AVAILABILITY = commandAvailabilitySpecById('close-tab');
const AGENT_PANEL_AVAILABILITY = commandAvailabilitySpecById('toggle-agent-panel');
const OPEN_IN_NEW_WINDOW_AVAILABILITY = commandAvailabilitySpecById('open-in-new-window');
const REVEAL_AVAILABILITY = commandAvailabilitySpecById('reveal-in-finder');
const SEND_TO_AI_AVAILABILITY = commandAvailabilitySpecById('send-to-ai');
const FULL_PATH_AVAILABILITY = commandAvailabilitySpecById('copy-full-path');
const MENU_TRIGGER_CLASSES = 'min-w-6 justify-center px-1 py-1 text-xs font-normal';

type MenuOpenChangeHandler = NonNullable<ComponentProps<typeof MenubarMenu>['onOpenChange']>;

function AppMenubarMenu({
  label,
  onOpenChange,
  children,
}: {
  readonly label: string;
  readonly onOpenChange: MenuOpenChangeHandler;
  readonly children: ReactNode;
}) {
  const [closedForSibling, setClosedForSibling] = useState(false);
  return (
    <MenubarMenu
      onOpenChange={(open, details) => {
        setClosedForSibling(details.reason === 'sibling-open');
        onOpenChange(open, details);
      }}
    >
      <MenubarTrigger className={MENU_TRIGGER_CLASSES}>{label}</MenubarTrigger>
      <MenubarContent data-bug-report-launcher="" finalFocus={closedForSibling ? false : undefined}>
        {children}
      </MenubarContent>
    </MenubarMenu>
  );
}

interface AppMenubarProps {
  readonly className?: string;
}

export function AppMenubar({ className }: AppMenubarProps) {
  const { t } = useLingui();
  const storeOwnsDocIdentity = useStoreOwnsDocIdentity();
  const fileOps = useFileOpsCapabilities();
  const bridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;
  const terminalAvailable = useTerminalAvailable(bridge);
  const hiddenFiles = useViewMenuState();
  const [open, setOpen] = useState(false);
  const snapshot = useNativeMenuSnapshot(bridge, open);
  const [recentBrains, setRecentBrains] = useState<readonly RecentBrainEntry[]>([]);
  const singleFile = useSingleFileMode();
  const localFs = useHasLocalFs();
  const syncedFolder = useSyncedFolderActive();
  const { canEdit } = useDocumentAccess();
  const focusBeforeMenu = useRef<Element | null>(null);

  if (!shouldShowAppMenubar() || bridge == null || bridge.menu == null) return null;
  const menu: NonNullable<OkDesktopBridge['menu']> = bridge.menu;
  const loneFileWindow = bridge.windowKind === 'lone-file';

  const dispatch = (request: OkMenuUiDispatchRequest): void => {
    void menu.dispatch(request).catch(() => {});
  };

  const editHistory = (direction: 'undo' | 'redo'): void => {
    performEditHistory(direction, focusBeforeMenu.current, (role) =>
      dispatch({ kind: 'role', role }),
    );
  };

  const landing = bridge.landing;

  const refreshSnapshot = (): void => {
    landing
      ?.recentBrains()
      .then(setRecentBrains)
      .catch(() => setRecentBrains([]));
  };

  const rememberFocusOutside = (element: Element | null): void => {
    if (element?.closest('[role="menubar"], [role="menu"]') == null) {
      focusBeforeMenu.current = element;
    }
  };

  const landRecentBrain = (entry: RecentBrainEntry): void => {
    landing?.land({ kind: 'brain', brain: entry.brain }).catch(() => {
      toast.show({ title: t`Failed to open brain.`, tone: 'error' });
    });
  };

  const onMenuOpenChange: MenuOpenChangeHandler = (nextOpen, { reason }) => {
    if (reason !== 'sibling-open') setOpen(nextOpen);
    if (nextOpen) refreshSnapshot();
  };

  const activeKind = snapshot?.activeTarget.kind ?? null;
  const targetKind: ContextualTargetKind = activeKind ?? 'project';
  const recentFiles = snapshot?.recentFiles ?? [];
  const localFilesOffered = snapshot?.localFs ?? localFs;
  const duplicableHere = evaluateCommandEnabled(DUPLICATE_AVAILABILITY, {
    canChangeShowHiddenFiles: hiddenFiles.canChangeShowHiddenFiles === true,
    activeTargetKind: targetKind,
    storeOwnsDocIdentity,
    fileOps,
  });
  const view = snapshot?.viewMenuState;
  const commandContext: CommandContext = {
    hiddenFilesOffered: hiddenFiles.hiddenFilesOffered === true,
    host: 'desktop',
    activeTargetKind: targetKind,
    singleFile,
    terminalCapable: terminalAvailable,
    terminalLive: view?.terminalLive === true,
    canExpandAll: view?.canExpandAll ?? true,
    canCollapseAll: view?.canCollapseAll ?? true,
    hasActiveDoc: activeKind === 'doc',
    localFs: snapshot?.localFs ?? localFs,
    syncedFolder,
  };
  const revealLabel = revealInFileManagerLabel(bridge.platform, t);
  const agentPanelEnabled =
    evaluateCommandAvailability(AGENT_PANEL_AVAILABILITY, commandContext) && !loneFileWindow;
  let agentPanelLabel = view?.agentPanelVisible === true ? t`Hide Agents` : t`Show Agents`;
  if (view?.hasEditorSelection === true) agentPanelLabel = t`Ask AI About Selection`;

  return (
    <Menubar
      data-testid="app-menubar"
      className={cn(
        'h-auto rounded-none border-0 bg-transparent p-0 shadow-none [-webkit-app-region:no-drag]',
        className,
      )}
      onPointerDownCapture={() => {
        rememberFocusOutside(deepActiveElement());
      }}
      onFocusCapture={(event) => {
        const from = event.relatedTarget;
        const remembered = focusBeforeMenu.current;
        if (!(from instanceof Element)) return;
        const retargeted =
          remembered?.isConnected === true &&
          !from.contains(remembered) &&
          containsComposed(from, remembered);
        if (!retargeted) rememberFocusOutside(from);
      }}
    >
      <AppMenubarMenu label={t`File`} onOpenChange={onMenuOpenChange}>
        {canEdit ? (
          <>
            <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'new-doc' })}>
              {t`New file`}
              <MenubarShortcut>Ctrl+N</MenubarShortcut>
            </MenubarItem>
            <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'new-folder' })}>
              {t`New folder`}
            </MenubarItem>
          </>
        ) : null}
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'new-window' })}>
          {t`New window`}
          <MenubarShortcut>Ctrl+Shift+N</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        <MenubarSub>
          <MenubarSubTrigger>{t`Recent brain`}</MenubarSubTrigger>
          <MenubarSubContent>
            {recentBrains.length === 0 ? (
              <MenubarItem disabled>{t`No recent brains`}</MenubarItem>
            ) : (
              <>
                {recentBrains.slice(0, 10).map((entry) => (
                  <MenubarItem key={brainKey(entry.brain)} onClick={() => landRecentBrain(entry)}>
                    {entry.name}
                  </MenubarItem>
                ))}
                <MenubarSeparator />
                <MenubarItem
                  onClick={() => dispatch({ kind: 'command', command: 'clear-recent-projects' })}
                >
                  {t`Clear menu`}
                </MenubarItem>
              </>
            )}
          </MenubarSubContent>
        </MenubarSub>
        {localFilesOffered ? (
          <MenubarSub>
            <MenubarSubTrigger>{t`Recent files`}</MenubarSubTrigger>
            <MenubarSubContent>
              {recentFiles.length === 0 ? (
                <MenubarItem disabled>{t`No recent files`}</MenubarItem>
              ) : (
                <>
                  {recentFiles.slice(0, 10).map((entry) => (
                    <MenubarItem
                      key={entry.path}
                      onClick={() =>
                        dispatch({
                          kind: 'command',
                          command: 'open-recent-file',
                          path: entry.path,
                        })
                      }
                    >
                      {entry.name}
                    </MenubarItem>
                  ))}
                  <MenubarSeparator />
                  <MenubarItem
                    onClick={() => dispatch({ kind: 'command', command: 'clear-recent-files' })}
                  >
                    {t`Clear menu`}
                  </MenubarItem>
                </>
              )}
            </MenubarSubContent>
          </MenubarSub>
        ) : null}
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'new-project' })}>
          {t`New brain…`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'open-folder-dialog' })}>
          {t`Open folder…`}
          <MenubarShortcut>Ctrl+O</MenubarShortcut>
        </MenubarItem>
        <MenubarItem
          disabled={!evaluateCommandAvailability(OPEN_FILE_AVAILABILITY, commandContext)}
          onClick={() =>
            void runWithToast(async () => {
              await bridge.project.openFile();
            }, t`Command failed.`)
          }
        >
          {t`Open file…`}
          <MenubarShortcut>Ctrl+Shift+O</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        {canEdit ? (
          <>
            <MenubarItem
              aria-label={duplicableHere ? undefined : duplicateUnavailableMessage()}
              disabled={
                !commandAdmitsTargetKind(DUPLICATE_AVAILABILITY, targetKind) || !duplicableHere
              }
              onClick={() => dispatch({ kind: 'menu-action', action: 'duplicate' })}
            >
              <span className="flex-1">{t`Duplicate`}</span>
              {duplicableHere ? null : (
                <span
                  aria-hidden="true"
                  className="ms-2 whitespace-nowrap text-muted-foreground text-xs"
                >
                  {duplicateUnavailableHint()}
                </span>
              )}
              <MenubarShortcut>Ctrl+D</MenubarShortcut>
            </MenubarItem>
            <MenubarItem
              disabled={activeKind === null}
              onClick={() => dispatch({ kind: 'menu-action', action: 'rename' })}
            >
              {t`Rename`}
            </MenubarItem>
            {singleFile ? null : (
              <MenubarItem
                disabled={activeKind === null}
                onClick={() => dispatch({ kind: 'menu-action', action: 'move-to-trash' })}
              >
                {t`Move to Trash`}
                <MenubarShortcut>Ctrl+Del</MenubarShortcut>
              </MenubarItem>
            )}
            <MenubarSeparator />
          </>
        ) : null}
        <MenubarItem
          disabled={!evaluateCommandAvailability(REVEAL_AVAILABILITY, commandContext)}
          onClick={() => dispatch({ kind: 'menu-action', action: 'reveal-in-finder' })}
        >
          {revealLabel}
        </MenubarItem>
        <MenubarItem
          disabled={!evaluateCommandAvailability(SEND_TO_AI_AVAILABILITY, commandContext)}
          onClick={() => dispatch({ kind: 'menu-action', action: 'send-to-ai' })}
        >
          {t`Open with AI`}
        </MenubarItem>
        <MenubarSub>
          <MenubarSubTrigger>{t`Copy path`}</MenubarSubTrigger>
          <MenubarSubContent>
            <MenubarItem
              disabled={!evaluateCommandAvailability(FULL_PATH_AVAILABILITY, commandContext)}
              onClick={() => dispatch({ kind: 'menu-action', action: 'copy-full-path' })}
            >
              {t`Full path`}
            </MenubarItem>
            <MenubarItem
              onClick={() => dispatch({ kind: 'menu-action', action: 'copy-relative-path' })}
            >
              {t`Relative path`}
            </MenubarItem>
          </MenubarSubContent>
        </MenubarSub>
        <MenubarSeparator />
        {snapshot?.canReconfigureMcpWiring === true && (
          <>
            <MenubarItem
              onClick={() => dispatch({ kind: 'command', command: 'reconfigure-mcp-wiring' })}
            >
              {t`Set up OpenKnowledge integrations…`}
            </MenubarItem>
            <MenubarSeparator />
          </>
        )}
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'open-settings' })}>
          {t`Settings…`}
          <MenubarShortcut>Ctrl+,</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        <MenubarItem
          disabled={!evaluateCommandAvailability(CLOSE_TAB_AVAILABILITY, commandContext)}
          onClick={() => dispatch({ kind: 'menu-action', action: 'close-active-tab-or-window' })}
        >
          {t`Close tab`}
          <MenubarShortcut>Ctrl+W</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'quit' })}>
          {t`Exit`}
        </MenubarItem>
      </AppMenubarMenu>

      <AppMenubarMenu label={t`Edit`} onOpenChange={onMenuOpenChange}>
        <MenubarItem onClick={() => editHistory('undo')}>
          {t`Undo`}
          <MenubarShortcut>Ctrl+Z</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => editHistory('redo')}>
          {t`Redo`}
          <MenubarShortcut>Ctrl+Y</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'cut' })}>
          {t`Cut`}
          <MenubarShortcut>Ctrl+X</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'copy' })}>
          {t`Copy`}
          <MenubarShortcut>Ctrl+C</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'paste' })}>
          {t`Paste`}
          <MenubarShortcut>Ctrl+V</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'selectAll' })}>
          {t`Select All`}
          <MenubarShortcut>Ctrl+A</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        <MenubarCheckboxItem
          checked={snapshot?.spellCheckEnabled ?? false}
          disabled={!snapshot?.canChangeSpellCheck}
          onCheckedChange={() =>
            void runWithToast(async () => {
              await bridge.spellcheck.toggle();
            }, t`Command failed.`)
          }
        >
          {t`Check spelling while typing`}
        </MenubarCheckboxItem>
      </AppMenubarMenu>

      <AppMenubarMenu label={t`View`} onOpenChange={onMenuOpenChange}>
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'navigate-back' })}>
          {t`Back`}
          <MenubarShortcut>Alt+Left</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'navigate-forward' })}>
          {t`Forward`}
          <MenubarShortcut>Alt+Right</MenubarShortcut>
        </MenubarItem>
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'reload' })}>
          {t`Reload`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'forceReload' })}>
          {t`Force Reload`}
        </MenubarItem>
        {snapshot?.showDevToolsMenu === true && (
          <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'toggleDevTools' })}>
            {t`Toggle Developer Tools`}
          </MenubarItem>
        )}
        {snapshot?.simulatedOffline !== undefined && (
          <MenubarCheckboxItem
            checked={snapshot.simulatedOffline}
            onCheckedChange={() =>
              dispatch({ kind: 'command', command: 'toggle-simulate-offline' })
            }
          >
            {t`Simulate Offline`}
          </MenubarCheckboxItem>
        )}
        <MenubarSeparator />
        <MenubarItem
          disabled={loneFileWindow}
          onClick={() => dispatch({ kind: 'menu-action', action: 'toggle-sidebar' })}
        >
          {view?.sidebarVisible === false ? t`Show sidebar` : t`Hide sidebar`}
          <MenubarShortcut>Ctrl+Alt+S</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'toggle-doc-panel' })}>
          {view?.docPanelVisible === false ? t`Show document panel` : t`Hide document panel`}
          <MenubarShortcut>Ctrl+Alt+B</MenubarShortcut>
        </MenubarItem>
        {terminalAvailable && (
          <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'toggle-terminal' })}>
            {view?.terminalVisible === true ? t`Hide Terminal` : t`Show Terminal`}
            <MenubarShortcut>Ctrl+J</MenubarShortcut>
          </MenubarItem>
        )}
        <MenubarItem
          disabled={!agentPanelEnabled}
          onClick={() => dispatch({ kind: 'menu-action', action: 'toggle-agent-panel' })}
        >
          {agentPanelLabel}
          <MenubarShortcut>Ctrl+L</MenubarShortcut>
        </MenubarItem>
        {hiddenFiles.hiddenFilesOffered && (
          <>
            <MenubarSeparator />
            <MenubarCheckboxItem
              checked={hiddenFiles.showHiddenFiles === true}
              disabled={!hiddenFiles.canChangeShowHiddenFiles}
              onCheckedChange={() =>
                dispatch({ kind: 'menu-action', action: 'toggle-show-hidden-files' })
              }
            >
              {t`Show hidden files`}
              <MenubarShortcut>Ctrl+Shift+.</MenubarShortcut>
            </MenubarCheckboxItem>
          </>
        )}
        {(commandContext.canExpandAll || commandContext.canCollapseAll) && <MenubarSeparator />}
        {commandContext.canExpandAll && (
          <MenubarItem
            disabled={loneFileWindow}
            onClick={() => dispatch({ kind: 'menu-action', action: 'expand-all-tree' })}
          >
            {t`Expand all`}
          </MenubarItem>
        )}
        {commandContext.canCollapseAll && (
          <MenubarItem
            disabled={loneFileWindow}
            onClick={() => dispatch({ kind: 'menu-action', action: 'collapse-all-tree' })}
          >
            {t`Collapse all`}
          </MenubarItem>
        )}
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'resetZoom' })}>
          {t`Actual Size`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'zoomIn' })}>
          {t`Zoom In`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'zoomOut' })}>
          {t`Zoom Out`}
        </MenubarItem>
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'toggleFullScreen' })}>
          {t`Toggle Full Screen`}
          <MenubarShortcut>F11</MenubarShortcut>
        </MenubarItem>
      </AppMenubarMenu>

      <AppMenubarMenu label={t`Terminal`} onOpenChange={onMenuOpenChange}>
        <MenubarItem
          disabled={!terminalAvailable}
          onClick={() => dispatch({ kind: 'menu-action', action: 'new-terminal' })}
        >
          {t`New Terminal`}
        </MenubarItem>
        <MenubarItem
          disabled={!terminalAvailable || snapshot?.canOpenTerminalWindow !== true}
          onClick={() => dispatch({ kind: 'command', command: 'new-terminal-window' })}
        >
          {t`New Terminal Window`}
        </MenubarItem>
        <MenubarItem
          disabled={!terminalAvailable}
          onClick={() => dispatch({ kind: 'menu-action', action: 'move-terminal' })}
        >
          {view?.terminalPlacement === 'right'
            ? t`Move Terminal to bottom`
            : t`Move Terminal to right`}
        </MenubarItem>
        <MenubarItem
          disabled={!terminalAvailable || view?.terminalLive !== true}
          onClick={() => dispatch({ kind: 'menu-action', action: 'kill-terminal' })}
        >
          {t`Kill Terminal`}
        </MenubarItem>
      </AppMenubarMenu>

      <AppMenubarMenu label={t`Window`} onOpenChange={onMenuOpenChange}>
        <MenubarItem
          disabled={!evaluateCommandAvailability(OPEN_IN_NEW_WINDOW_AVAILABILITY, commandContext)}
          onClick={() => {
            if (snapshot?.activeTarget.kind === 'doc') {
              void openDocInNoteWindow(
                DocumentPathSchema.parse(snapshot.activeTarget.identifier),
                'window-menu',
              );
            }
          }}
        >
          {t`Open in New Window`}
        </MenubarItem>
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'minimize' })}>
          {t`Minimize`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'close' })}>
          {t`Close Window`}
        </MenubarItem>
      </AppMenubarMenu>

      <AppMenubarMenu label={t`Help`} onOpenChange={onMenuOpenChange}>
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'open-github' })}>
          {t`OpenKnowledge on GitHub`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'open-docs' })}>
          {t`Documentation`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'command', command: 'open-discord' })}>
          {t`Join us on Discord`}
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'report-bug' })}>
          {t`Report a bug…`}
          <MenubarShortcut>Ctrl+Shift+D</MenubarShortcut>
        </MenubarItem>
        <MenubarItem onClick={() => dispatch({ kind: 'menu-action', action: 'send-feedback' })}>
          {t`Send feedback…`}
        </MenubarItem>
        {bridge.config?.updateEligibility !== 'self-managed' &&
          snapshot?.canCheckForUpdates === true && (
            <>
              <MenubarSeparator />
              <MenubarItem
                onClick={() => dispatch({ kind: 'command', command: 'check-for-updates' })}
              >
                {t`Check for updates…`}
              </MenubarItem>
            </>
          )}
        <MenubarSeparator />
        <MenubarItem onClick={() => dispatch({ kind: 'role', role: 'about' })}>
          {aboutAppLabel(bridge.platform, t)}
        </MenubarItem>
      </AppMenubarMenu>
    </Menubar>
  );
}
