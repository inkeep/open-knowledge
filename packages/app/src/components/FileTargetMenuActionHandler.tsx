import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent } from 'react';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import {
  openInstallUrl,
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  enabledThreadAgents,
  resolveLauncherSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import {
  pickEffectiveDefaultAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import {
  buildSendToAiInputForActiveTarget,
  resolveActiveTargetAbsPath,
  resolveActiveTargetRelativePath,
  resolveActiveTargetSyncedItem,
} from '@/lib/file-menu-target-resolvers';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { useStickyAgent } from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';

const FILE_TARGET_MENU_ACTIONS = [
  'reveal-in-finder',
  'send-to-ai',
  'copy-full-path',
  'copy-relative-path',
] as const;

type FileTargetMenuAction = (typeof FILE_TARGET_MENU_ACTIONS)[number];

function assertNeverFileTargetMenuAction(action: never): never {
  throw new Error(`Unhandled file menu action: ${String(action)}`);
}

export function FileTargetMenuActionHandler() {
  const { t } = useLingui();
  const { activeTarget } = useDocumentContext();
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const workspace = useBrain();
  const offersSyncedReveal = useSyncedFolderActive() && workspace === null;
  const singleFile = useSingleFileMode();
  const handoffInstallStates = useInstalledAgents().states;
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const terminalLaunch = useTerminalLaunch();
  const enabledOverrides = useEnabledOverrides();
  const registeredAgents = useRegisteredAgents();
  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const stickyAgentId = useStickyAgent();

  const handle = useEffectEvent((action: FileTargetMenuAction) => {
    switch (action) {
      case 'reveal-in-finder': {
        if (!bridge) return;
        if (workspace) {
          void bridge.shell.showItemInFolder(resolveActiveTargetAbsPath(activeTarget, workspace));
          return;
        }
        if (offersSyncedReveal) void revealSyncedItem(resolveActiveTargetSyncedItem(activeTarget));
        return;
      }
      case 'send-to-ai': {
        const inAppAgents = enabledThreadAgents(registeredAgents, enabledOverrides);
        const selection = resolveLauncherSelection({
          sticky: stickyAgentId,
          effectiveThreadAgent: pickEffectiveDefaultAgent(inAppAgents, defaultRegisteredAgent),
          enabledClis:
            terminalLaunch !== null
              ? enabledTerminalClis(enabledOverrides, terminalLaunch.installedClis)
              : [],
          enabledDesktopTargets: enabledDesktopTargets(enabledOverrides, handoffInstallStates),
          unresolvedDesktopTargets: unresolvedDesktopTargets(
            enabledOverrides,
            handoffInstallStates,
          ),
          installedClis: terminalLaunch?.installedClis ?? {},
          terminalAvailable: terminalLaunch !== null,
          threadsAvailable: !singleFile,
          desktopSelectable: true,
        });
        if (selection.kind === 'none') {
          toast.show({
            title:
              singleFile && inAppAgents.length > 0
                ? t`Agents in the app don’t work with a single file`
                : t`No AI agents installed`,
            tone: 'error',
          });
          return;
        }
        const input = buildSendToAiInputForActiveTarget(activeTarget, workspace);
        if (!input) return;
        if (selection.kind === 'thread') {
          startAgentThreadForInput(input, {
            agent: { source: selection.agent.source, id: selection.agent.id },
          });
          return;
        }
        if (selection.kind === 'cli') {
          terminalLaunch?.launchInTerminal(input, selection.cli);
          return;
        }
        if (selection.kind === 'terminal') return;
        const target = VISIBLE_TARGETS.find((tg) => tg.id === selection.target);
        if (!target) return;
        if (handoffInstallStates[target.id]?.installed !== true) {
          void openInstallUrl(target);
          toast.show({
            title: t`${target.displayName} isn't installed yet — opening its download page.`,
            tone: 'info',
          });
          return;
        }
        void dispatchHandoff(target.id, input, {
          installState: handoffInstallStates[target.id],
        });
        return;
      }
      case 'copy-full-path': {
        if (!workspace) return;
        copyFullPathWithToast(resolveActiveTargetAbsPath(activeTarget, workspace));
        return;
      }
      case 'copy-relative-path': {
        const relPath = resolveActiveTargetRelativePath(activeTarget);
        if (relPath === '') {
          toast.show({ title: t`No file or folder selected`, tone: 'error' });
          return;
        }
        copyRelativePathWithToast(relPath);
        return;
      }
      default:
        assertNeverFileTargetMenuAction(action);
    }
  });

  useEffect(
    () => subscribeLocalMenuAction(FILE_TARGET_MENU_ACTIONS, (action) => handle(action)),
    [],
  );

  return null;
}
