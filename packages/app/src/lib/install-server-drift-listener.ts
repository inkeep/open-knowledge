import { msg, t } from '@lingui/core/macro';
import { onServerWithoutBrainApi } from '@/lib/brain-api-support';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import { createInstallerBannerStore } from '@/lib/installer-banner-store';
import {
  type ReceivedServerRestartFailure,
  receivedRestartFailureMessage,
  restartBrainServer,
  type ServerRestartBridge,
  serverRestartRunning,
} from '@/lib/restart-collab-server';
import { toast, toastId } from '@/lib/toast';

export const restartDisruptionWarningMessage = msg`Restarting closes this brain's server. Connected agents (Claude Code, Codex, Cursor) will see their OpenKnowledge MCP connection close unexpectedly — you may need to restart the agent, or toggle its OpenKnowledge MCP server off and on, to reconnect.`;

export const restartWithAppVersionLabel = msg`Restart with this app's version`;

export const restartingServerMessage = msg`Restarting the server…`;

export function restartDisruptionWarning(): string {
  return i18n._(restartDisruptionWarningMessage);
}

export const serverWithoutBrainApiMessage = msg`This brain is running an older version of OpenKnowledge. Until it restarts with this app's version, search can't match page contents, comments are unavailable, and link previews show no tags or excerpts.`;

export function serverWithoutBrainApiToastBody(): string {
  return i18n._(serverWithoutBrainApiMessage);
}

export function restartSuccessMessage(appRuntime: string): string {
  return t`Restarted — now running v${appRuntime}.`;
}

export function restartFailureMessage(failure: ReceivedServerRestartFailure): string {
  return receivedRestartFailureMessage(failure, () => {
    const cliCommand = okCliCommandName();
    return t`Couldn't restart the server automatically. Try running \`${cliCommand} stop all\` in a terminal, then reopen this brain — or restart your computer if it persists.`;
  });
}

const RESTART_PROGRESS_TOAST_ID = toastId('server-restart-progress');

export const serverRestartOffer = createInstallerBannerStore();

registerBrainScopeReset(() => serverRestartOffer.publish(null));

export async function restartServerWithAppVersion(bridge: ServerRestartBridge): Promise<void> {
  if (serverRestartRunning()) return;
  const restart = restartBrainServer(bridge);
  serverRestartOffer.publish(null);
  toast.show({
    title: i18n._(restartingServerMessage),
    lifetime: { kind: 'loading' },
    id: RESTART_PROGRESS_TOAST_ID,
  });
  const outcome: OkServerRestartOutcome | null = await restart.catch(() => null);
  if (outcome?.ok === false) {
    toast.show({
      title: restartFailureMessage(outcome),
      tone: 'error',
      id: RESTART_PROGRESS_TOAST_ID,
      lifetime: { kind: 'until-closed' },
    });
    return;
  }
  toast.clear(RESTART_PROGRESS_TOAST_ID);
}

export function installServerDriftListener(opts: {
  bridge: OkDesktopBridge | undefined;
}): (() => void) | undefined {
  const bridge = opts.bridge;
  if (!bridge) return undefined;

  const unsubscribeBrainApi = onServerWithoutBrainApi(() => {
    if (serverRestartRunning()) return;
    serverRestartOffer.publish({
      body: serverWithoutBrainApiMessage,
      detail: restartDisruptionWarningMessage,
      action: { kind: 'act', label: restartWithAppVersionLabel },
      onAction: () => {
        serverRestartOffer.publish(null);
        void restartServerWithAppVersion(bridge);
      },
      onDismiss: () => serverRestartOffer.publish(null),
    });
  });

  const unsubscribeRestarted = bridge.onServerRestarted((info) => {
    toast.show({ title: restartSuccessMessage(info.appRuntime), tone: 'success' });
  });

  return () => {
    unsubscribeBrainApi();
    unsubscribeRestarted();
  };
}
