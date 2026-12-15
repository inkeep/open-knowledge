import { desktopChannelLabel } from '@inkeep/openknowledge-core/constants/product';
import { t } from '@lingui/core/macro';
import { getShownBrain, type ShownBrain } from '@/lib/brain-scope';
import { okCliCommandName, okCliRunsFolderCommands, okProductName } from '@/lib/channel-cli-copy';
import type {
  OkDesktopBridge,
  OkServerRestartFailure,
  OkServerRestartOutcome,
} from '@/lib/desktop-bridge-types';
import { toast, toastId } from '@/lib/toast';

export function showServerRestartFailure(message: string): void {
  toast.show({
    id: toastId('server-restart-error'),
    title: message,
    tone: 'error',
    lifetime: { kind: 'until-closed' },
  });
}

export type ServerRestartBridge = Pick<OkDesktopBridge, 'restartServer'>;

const runningRestarts = new Map<ShownBrain | null, Promise<OkServerRestartOutcome>>();
const restartRunningListeners = new Set<() => void>();
const restartSucceededListeners = new Set<() => void>();

function notifyRestartRunning(): void {
  for (const listener of restartRunningListeners) listener();
}

export function serverRestartRunning(): boolean {
  return runningRestarts.size > 0;
}

export function onServerRestartRunningChange(listener: () => void): () => void {
  restartRunningListeners.add(listener);
  return () => {
    restartRunningListeners.delete(listener);
  };
}

export function onServerRestartSucceeded(listener: () => void): () => void {
  restartSucceededListeners.add(listener);
  return () => {
    restartSucceededListeners.delete(listener);
  };
}

export function restartBrainServer(bridge: ServerRestartBridge): Promise<OkServerRestartOutcome> {
  const shown = getShownBrain();
  const running = runningRestarts.get(shown);
  if (running !== undefined) return running;
  const restart = (async () => bridge.restartServer())();
  const settle = () => {
    if (runningRestarts.get(shown) !== restart) return;
    runningRestarts.delete(shown);
    notifyRestartRunning();
  };
  runningRestarts.set(shown, restart);
  notifyRestartRunning();
  restart.then((outcome) => {
    settle();
    if (!outcome.ok || getShownBrain() !== shown) return;
    for (const listener of restartSucceededListeners) listener();
  }, settle);
  return restart;
}

export type ReceivedServerRestartFailure =
  | OkServerRestartFailure
  | { readonly ok: false; readonly reason: string; readonly holderChannel?: unknown };

export function receivedRestartFailureMessage(
  failure: ReceivedServerRestartFailure,
  genericMessage: () => string,
): string {
  if (failure.reason === 'other-channel' && typeof failure.holderChannel === 'string') {
    return otherChannelRestartMessage(failure.holderChannel);
  }
  if (failure.reason === 'still-stopping') return stillStoppingRestartMessage();
  return genericMessage();
}

export function restartServerFailureMessage(failure: ReceivedServerRestartFailure): string {
  return receivedRestartFailureMessage(failure, () => {
    if (!okCliRunsFolderCommands()) {
      const productName = okProductName();
      return t`Couldn't restart the server. Quit and reopen ${productName}, then try again.`;
    }
    const cliCommand = okCliCommandName();
    return t`Couldn't restart the server. Try \`${cliCommand} start\` in this folder.`;
  });
}

function stillStoppingRestartMessage(): string {
  return t`The server is still shutting down and saving this brain. Wait for it to finish, then restart it again.`;
}

function otherChannelRestartMessage(holderChannel: string): string {
  const holder = desktopChannelLabel(holderChannel);
  return t`${holder} is serving this brain, so this app won't stop it. Close this window and open the brain again to stop ${holder}'s server and open the brain here.`;
}

export async function restartCollabServer(
  bridge: ServerRestartBridge,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const outcome = await restartBrainServer(bridge);
  if (outcome.ok) return { ok: true };
  return { ok: false, message: restartServerFailureMessage(outcome) };
}
