import {
  type BrainKey,
  brainKey,
  type CloudAccountRef,
  type CloudServer,
  identityOf,
  type LoneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  type ScopedStorageScope,
} from '@inkeep/openknowledge-core/names';
import {
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  isShellPage,
  subscribeBrowserBrain,
} from './brain-capabilities';
import {
  getPinnedBrowserLocalBrainId,
  getShownBrain,
  type ShownBrain,
  subscribeShownBrain,
} from './brain-scope';
import type { CloudBrainRef, DeviceBrainRef } from './data/clients/clients';
import { pageAccountId } from './page-account';

export type PageBrain =
  | { readonly kind: 'local'; readonly brain: DeviceBrainRef }
  | { readonly kind: 'cloud'; readonly brain: CloudBrainRef }
  | { readonly kind: 'lone-file'; readonly digest: LoneFileDigest };

function localWebUiBrain(): PageBrain | undefined {
  const rawBrainId = getPinnedBrowserLocalBrainId() ?? getBrowserBrainId();
  const brainId = rawBrainId === null ? undefined : parseDeviceBrainId(rawBrainId);
  return brainId === undefined ? undefined : { kind: 'local', brain: { host: 'device', brainId } };
}

export function pageBrain(): PageBrain | undefined {
  const shown = getShownBrain();
  if (shown !== null) return shown;
  return isShellPage() ? undefined : localWebUiBrain();
}

export function pageBrainKey(): BrainKey | null {
  const brain = pageBrain();
  switch (brain?.kind) {
    case 'cloud':
    case 'local':
      return brainKey(identityOf(brain.brain));
    case 'lone-file':
    case undefined:
      return null;
  }
}

export function shownBrainStorageScope(shown: PageBrain | ShownBrain): ScopedStorageScope {
  switch (shown.kind) {
    case 'local':
    case 'cloud':
      return { per: 'brain', brain: shown.brain };
    case 'lone-file':
      return { per: 'lone-file', digest: shown.digest };
  }
}

export function brainStorageScope(): ScopedStorageScope | undefined {
  const brain = pageBrain();
  return brain === undefined ? undefined : shownBrainStorageScope(brain);
}

export function subscribePageBrain(listener: () => void): () => void {
  const stopShown = subscribeShownBrain(listener);
  const stopBrain = subscribeBrowserBrain(listener);
  return () => {
    stopShown();
    stopBrain();
  };
}

export function thisPageCloudServer(): CloudServer {
  const desktop = window.okDesktop;
  if (desktop !== undefined) {
    if (desktop.config.cloudServer === null)
      throw new Error('Account storage requires a configured server.');
    return desktop.config.cloudServer;
  }
  const server = parseCloudServer(window.location.origin);
  if (server === undefined)
    throw new Error(
      'A web page belongs to the Cloud server of its own origin, and this origin is not http or https.',
    );
  return server;
}

export function cloudAccountRef(accountId: string): CloudAccountRef {
  return { server: thisPageCloudServer(), accountId };
}

export function accountStorageScope(accountId: string): ScopedStorageScope {
  return { per: 'account', account: cloudAccountRef(accountId) };
}

export function workspaceStorageScope(accountId: string, workspaceId: string): ScopedStorageScope {
  return {
    per: 'workspace',
    workspace: { host: 'cloud', account: cloudAccountRef(accountId), workspaceId },
  };
}

export function cloudBrainStorageScope(
  account: CloudAccountRef,
  brainId: string,
): ScopedStorageScope {
  const cloudBrainId = parseCloudBrainId(brainId);
  return {
    per: 'brain',
    brain:
      cloudBrainId === undefined ? undefined : { host: 'cloud', account, brainId: cloudBrainId },
  };
}

export type PageAccountForStorage =
  | { readonly signedIn: true; readonly account: CloudAccountRef }
  | { readonly signedIn: false };

function shownCloudBrainPrincipal(): string | null {
  return getShownBrain()?.kind === 'cloud' ? (getBrowserBrainPrincipal()?.id ?? null) : null;
}

export function pageAccountForStorage(): PageAccountForStorage | undefined {
  const pageAccount = pageAccountId();
  const brainAccount = shownCloudBrainPrincipal();
  if (pageAccount !== null && brainAccount !== null && pageAccount !== brainAccount)
    return undefined;
  const accountId = pageAccount ?? brainAccount;
  return accountId === null
    ? { signedIn: false }
    : { signedIn: true, account: cloudAccountRef(accountId) };
}

export function accountWhoseSessionEnds(): CloudAccountRef | undefined {
  const accountId = pageAccountId() ?? shownCloudBrainPrincipal();
  return accountId === null ? undefined : cloudAccountRef(accountId);
}
