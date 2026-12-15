import {
  CLOUD_LOCAL_RENDER_SCHEME,
  type CloudLocalRender,
  type CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { useSyncExternalStore } from 'react';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { subscribeAssetUploadStatuses } from '@/lib/asset-upload-status';
import { getShownBrain, registerBrainScopeReset, subscribeShownBrain } from '@/lib/brain-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { isNoteWindow } from '@/lib/note-window-mode';

const SRC_PARSE_BASE = 'https://asset-src.invalid/';

export function isLocalRenderSchemeUrl(src: string): boolean {
  try {
    return new URL(src, SRC_PARSE_BASE).protocol === `${CLOUD_LOCAL_RENDER_SCHEME}:`;
  } catch {
    return false;
  }
}

interface LocalRenderBridge {
  readonly localRender: () => Promise<CloudLocalRender | null>;
  readonly onLocalFilesChanged: (listener: () => void) => () => void;
}

const NO_FILES: ReadonlyMap<string, CloudLocalRenderFile> = new Map();
let files = NO_FILES;
const listeners = new Set<() => void>();
let attached: string | null = null;
let releaseStatuses: (() => void) | null = null;
let attachment = 0;
let asking = false;
let askAgain = false;
// precedent #project-scope-as-one-unit app-wide: the page's watch of the applied report and the scope, started once and kept for the page's life.
let stopWatching: (() => void) | null = null;

registerBrainScopeReset(detach);

function localRenderBridge(): LocalRenderBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud;
}

function sameCloudBrain(a: CloudBrainRef, b: CloudBrainRef): boolean {
  return (
    brainKey(identityOf(a)) === brainKey(identityOf(b)) &&
    a.account.accountId === b.account.accountId
  );
}

function shownCloudBrainMainKnows(): CloudBrainRef | null {
  const shown = getShownBrain();
  if (shown?.kind !== 'cloud') return null;
  if (isNoteWindow()) return shown.brain;
  const applied = appliedWindowView();
  return applied?.kind === 'brain' &&
    applied.brain.host === 'cloud' &&
    sameCloudBrain(applied.brain, shown.brain)
    ? shown.brain
    : null;
}

function sameFiles(
  a: ReadonlyMap<string, CloudLocalRenderFile>,
  b: ReadonlyMap<string, CloudLocalRenderFile>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [path, file] of a) {
    const other = b.get(path);
    if (other?.url !== file.url) return false;
  }
  return true;
}

function filesOf(answer: CloudLocalRender | null): ReadonlyMap<string, CloudLocalRenderFile> {
  if (answer === null || answer.files.length === 0) return NO_FILES;
  return new Map(answer.files.map((file) => [file.path, file]));
}

function publish(next: ReadonlyMap<string, CloudLocalRenderFile>): void {
  if (sameFiles(files, next)) return;
  files = next;
  for (const listener of listeners) listener();
}

function ask(localRender: () => Promise<CloudLocalRender | null>): void {
  if (asking) {
    askAgain = true;
    return;
  }
  asking = true;
  const askedAt = attachment;
  void localRender()
    .then(
      (answer) => {
        if (askedAt === attachment) publish(filesOf(answer));
      },
      (error: unknown) => {
        if (askedAt !== attachment) return;
        console.error('[local-render] main did not answer the local files', error);
        publish(NO_FILES);
      },
    )
    .finally(() => {
      if (askedAt !== attachment) return;
      asking = false;
      if (!askAgain) return;
      askAgain = false;
      ask(localRender);
    });
}

function detach(): void {
  const releasing = releaseStatuses;
  releaseStatuses = null;
  attached = null;
  attachment += 1;
  asking = false;
  askAgain = false;
  releasing?.();
  publish(NO_FILES);
}

function refresh(): void {
  const bridge = localRenderBridge();
  const localRender = bridge?.localRender;
  const brain = bridge === undefined ? null : shownCloudBrainMainKnows();
  if (brain === null || typeof localRender !== 'function') {
    if (attached !== null) detach();
    return;
  }
  const key = brainKey(identityOf(brain));
  if (key !== attached) {
    if (attached !== null) detach();
    attached = key;
    releaseStatuses = subscribeAssetUploadStatuses(refresh);
  }
  ask(localRender);
}

function watch(): void {
  if (stopWatching !== null) return;
  const stops = [subscribeAppliedWindowView(refresh), subscribeShownBrain(refresh)];
  const bridge = localRenderBridge();
  if (bridge !== undefined) stops.push(bridge.onLocalFilesChanged(refresh));
  stopWatching = () => {
    for (const stop of stops) stop();
  };
  refresh();
}

function subscribe(listener: () => void): () => void {
  watch();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function refreshLocalRender(): void {
  if (stopWatching !== null) refresh();
}

export function withPageLinks(value: string): string {
  let linked = value;
  for (const file of files.values()) linked = linked.split(file.url).join(assetHref(file.path));
  return linked;
}

export function useLocalRenderFile(path: string | null): CloudLocalRenderFile | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (path === null ? undefined : files.get(path)),
    () => undefined,
  );
}

export function _resetLocalRender(): void {
  stopWatching?.();
  stopWatching = null;
  detach();
  listeners.clear();
}
