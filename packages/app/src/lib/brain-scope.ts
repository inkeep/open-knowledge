import {
  canonicalCloudBrainPath,
  cloudBrainBaseUrl,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import type { LoneFileDigest } from '@inkeep/openknowledge-core/names';
import type { LoneFileSession } from '@inkeep/openknowledge-core/shell-bridge';
import {
  brainPathPrefix,
  installBrainOriginSource,
  installCloudBrainPathSource,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { useSyncExternalStore } from 'react';
import type { CloudBrainRef, DeviceBrainRef } from './data/clients/clients';
import './desktop-bridge-types';

export interface BrainScope {
  readonly brainPath: string | null;
}

const NO_BRAIN_SCOPE: BrainScope = { brainPath: null };

// precedent #project-scope-as-one-unit app-wide: the scope source itself, which the switch sets after the resets run.
let scope: BrainScope = NO_BRAIN_SCOPE;
// precedent #project-scope-as-one-unit app-wide: counts switches, so it must outlive each one.
let generation = 0;
// precedent #project-scope-as-one-unit app-wide: the open project's lifetime, aborted and replaced by the switch itself.
let brainLifetime = new AbortController();
const resets = new Set<() => void>();
const scopeListeners = new Set<() => void>();

let dataPath: string | null = null;

installCloudBrainPathSource(() => dataPath ?? scope.brainPath);

export function getBrainDataPath(): string | null {
  return dataPath ?? scope.brainPath;
}

export function setBrainDataPath(brainId: string): void {
  dataPath = canonicalCloudBrainPath(brainId);
}

registerBrainScopeReset(() => {
  dataPath = null;
});

export type ShownBrain =
  | {
      readonly kind: 'local';
      readonly brain: DeviceBrainRef;
      readonly server: string;
    }
  | { readonly kind: 'cloud'; readonly brain: CloudBrainRef; readonly name: string }
  | {
      readonly kind: 'lone-file';
      readonly server: string;
      readonly documentName: string;
      readonly fileName: string;
      readonly path: string;
      readonly digest: LoneFileDigest;
    };

export type BrainEntry =
  | {
      readonly brain: DeviceBrainRef;
      readonly server: string;
    }
  | { readonly brain: CloudBrainRef; readonly name: string };

let shown: ShownBrain | null = null;
const shownListeners = new Set<() => void>();
let shownServerHeld = false;

function show(next: ShownBrain | null): void {
  shown = next;
  shownServerHeld = false;
  for (const listener of shownListeners) listener();
}

export function holdShownLocalBrainServer(): () => void {
  const held = shown;
  if (held?.kind !== 'local') return () => {};
  shownServerHeld = true;
  return () => {
    if (shown === held) shownServerHeld = false;
  };
}

registerBrainScopeReset(() => {
  show(null);
});

let leaving = false;

registerBrainScopeReset(() => {
  leaving = false;
});

export function markBrainScopeLeaving(): void {
  leaving = true;
}

export function brainScopeLeaving(): boolean {
  return leaving;
}

export function enterBrain(entry: BrainEntry): void {
  if ('server' in entry) {
    show({ kind: 'local', brain: entry.brain, server: entry.server });
    return;
  }
  dataPath = canonicalCloudBrainPath(entry.brain.brainId);
  show({ kind: 'cloud', brain: entry.brain, name: entry.name });
}

export function enterLoneFile(session: LoneFileSession, digest: LoneFileDigest): void {
  show({
    kind: 'lone-file',
    server: session.origin,
    documentName: session.documentName,
    fileName: session.fileName,
    path: session.path,
    digest,
  });
}

export function getShownBrain(): ShownBrain | null {
  return shown;
}

export function shownOnThisComputer(brain: ShownBrain | null): boolean {
  return brain?.kind === 'local' || brain?.kind === 'lone-file';
}

export function subscribeShownBrain(listener: () => void): () => void {
  shownListeners.add(listener);
  return () => {
    shownListeners.delete(listener);
  };
}

export function useShownBrain(): ShownBrain | null {
  return useSyncExternalStore(subscribeShownBrain, getShownBrain, getShownBrain);
}

export function isShownLocalBrain(brain: DeviceBrainRef): boolean {
  return shown?.kind === 'local' && shown.brain.brainId === brain.brainId;
}

export function shownLocalBrainServer(brain: DeviceBrainRef): string | null {
  return shown?.kind === 'local' && shown.brain.brainId === brain.brainId && !shownServerHeld
    ? shown.server
    : null;
}

export function shownServerOrigin(): string | null {
  if (shownServerHeld) return null;
  return shown?.kind === 'local' || shown?.kind === 'lone-file' ? shown.server : null;
}

// precedent #project-scope-as-one-unit app-wide: the first local brain belongs to this page for its entire lifetime.
let pinnedBrowserLocalBrainId: string | undefined;

export function getPinnedBrowserLocalBrainId(): string | undefined {
  return pinnedBrowserLocalBrainId;
}

export function rememberBrowserLocalBrainId(brainId: string): boolean {
  if (pinnedBrowserLocalBrainId !== undefined) return false;
  pinnedBrowserLocalBrainId = brainId;
  return true;
}

export interface LocalPageServer {
  readonly origin: string;
  readonly brainId: string | undefined;
}

export function localPageServer(subject: ShownBrain | null = shown): LocalPageServer | undefined {
  if (typeof window === 'undefined' || subject?.kind === 'cloud') return undefined;
  if (window.okDesktop === undefined) {
    if (
      !/^https?:$/.test(window.location?.protocol) ||
      brainPathPrefix(window.location.pathname ?? '') !== null ||
      (window.document !== undefined && isCloudWebShell(window.document))
    )
      return undefined;
    return { origin: window.location.origin, brainId: pinnedBrowserLocalBrainId };
  }
  if (subject === null || (subject === shown && shownServerHeld)) return undefined;
  return {
    origin: subject.server,
    brainId: subject.kind === 'local' ? subject.brain.brainId : undefined,
  };
}

function pageAssetOrigin() {
  const subject = shown;
  if (typeof window !== 'undefined' && window.okDesktop !== undefined && subject?.kind === 'cloud')
    return cloudBrainBaseUrl(subject.brain.account.server, subject.brain.brainId);
  const local = localPageServer(subject);
  if (local === undefined) return null;
  const origin = window.okDesktop === undefined ? null : local.origin;
  return local.brainId === undefined ? origin : { origin, brainId: local.brainId };
}

installBrainOriginSource(pageAssetOrigin);

function socketOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws');
}

export function cloudCollaborationAddress(server: string, brainId: string): string {
  return `${socketOrigin(server)}${canonicalCloudBrainPath(brainId)}/collab`;
}

export function shownCollaborationAddress(subject = shown): string | null {
  switch (subject?.kind) {
    case undefined:
      return null;
    case 'cloud':
      return cloudCollaborationAddress(subject.brain.account.server, subject.brain.brainId);
    case 'local':
    case 'lone-file':
      return `${socketOrigin(subject.server)}/collab`;
  }
}

export function brainScopeFromPath(pathname: string): BrainScope {
  return { brainPath: brainPathPrefix(pathname) };
}

export function getBrainScope(): BrainScope {
  return scope;
}

export function getBrainScopeGeneration(): number {
  return generation;
}

export function getBrainScopeSignal(): AbortSignal {
  return brainLifetime.signal;
}

export function registerBrainScopeReset(reset: () => void): void {
  resets.add(reset);
}

export function subscribeBrainScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

export function initializeBrainScope(next: BrainScope): void {
  scope = next;
  generation += 1;
}

export function switchBrainScope(next: BrainScope): void {
  brainLifetime.abort();
  brainLifetime = new AbortController();
  for (const reset of resets) reset();
  scope = next;
  generation += 1;
  for (const listener of scopeListeners) listener();
}
