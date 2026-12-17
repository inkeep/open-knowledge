import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { createElement, Fragment } from 'react';
import { renderEntityName } from '@/components/entity-name';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import { createInstallerBannerStore } from '@/lib/installer-banner-store';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type ServerVersion, subscribeServerVersionChange } from '@/lib/server-version-store';
import { toast } from '@/lib/toast';
import type { UnsavedWorkReport } from '@/lib/unsaved-work';

// precedent #project-scope-as-one-unit app-wide: the prompt compares this tab's build with the installed app, which a brain switch does not change; only a reload or dismissing it ends it.
export const staleTabReloadPrompt = createInstallerBannerStore();

const NAMED_UNSAVED_DOCS = 3;

export type SavedWorkResult = 'saved' | 'unsaved' | 'reconnecting';
export type ReloadRefusalReason =
  | Exclude<SavedWorkResult, 'saved'>
  | 'unconfirmed'
  | 'not-kept-on-device'
  | 'unreadable-record';

export class DeviceSaveError extends Error {
  override name = 'DeviceSaveError';
}

export interface SavedWorkSource {
  awaitMismatchSettled(): Promise<void>;
  isMismatchRecycleInFlight(): boolean;
  hasUnsavedWork(): boolean;
  resyncUnsavedWork(): void;
  addUnsyncedWorkListener(cb: () => void): () => void;
}

export async function waitForSavedWork(
  source: SavedWorkSource,
  timeoutMs: number,
): Promise<SavedWorkResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), timeoutMs);
  });
  let unsubscribe = () => {};
  try {
    const recovery = source.awaitMismatchSettled().then(() => 'settled' as const);
    if ((await Promise.race([recovery, expired])) === 'expired') return 'reconnecting';
    if (source.isMismatchRecycleInFlight()) return 'reconnecting';
    if (!source.hasUnsavedWork()) return 'saved';
    source.resyncUnsavedWork();
    const synced = new Promise<'synced'>((resolve) => {
      unsubscribe = source.addUnsyncedWorkListener(() => {
        if (!source.hasUnsavedWork()) resolve('synced');
      });
    });
    return (await Promise.race([synced, expired])) === 'synced' ? 'saved' : 'unsaved';
  } finally {
    unsubscribe();
    clearTimeout(timer);
  }
}

export function watchForSavedWork(source: SavedWorkSource, onSaved: () => void): () => void {
  let stopped = false;
  let unsubscribe = () => {};
  const check = (): void => {
    if (stopped || source.isMismatchRecycleInFlight() || source.hasUnsavedWork()) return;
    stopped = true;
    unsubscribe();
    onSaved();
  };
  const start = (): void => {
    if (stopped) return;
    unsubscribe = source.addUnsyncedWorkListener(check);
    check();
  };
  void source.awaitMismatchSettled().then(start, start);
  return () => {
    stopped = true;
    unsubscribe();
  };
}

export function staleTabReloadBodyMessage({
  loaded,
  current,
}: {
  loaded: ServerVersion;
  current: ServerVersion;
}): MessageDescriptor {
  const serverVersion = current.runtimeVersion;
  const tabVersion = loaded.runtimeVersion;
  if (serverVersion !== null && tabVersion !== null && serverVersion !== tabVersion) {
    return msg`OpenKnowledge on this computer is now v${serverVersion}, but this tab is still running v${tabVersion}.`;
  }
  return msg`OpenKnowledge on this computer changed to a different build, but this tab is still running the old one.`;
}

export function staleTabReloadBody(versions: {
  loaded: ServerVersion;
  current: ServerVersion;
}): string {
  return i18n._(staleTabReloadBodyMessage(versions));
}

function unsavedDocsDetail(documentPaths: readonly string[]) {
  const shown = documentPaths
    .slice(
      0,
      documentPaths.length <= NAMED_UNSAVED_DOCS ? NAMED_UNSAVED_DOCS : NAMED_UNSAVED_DOCS - 1,
    )
    .map(escapeNameForDisplay);
  const others = documentPaths.length - shown.length;
  const labels =
    others === 0 ? shown : [...shown, plural(others, { one: '# other', other: '# others' })];
  const names = shown.map(renderEntityName).values();
  const parts = new Intl.ListFormat(i18n.locale || undefined).formatToParts(labels);
  const docs = createElement(
    Fragment,
    null,
    ...parts.map((part) =>
      part.type === 'element' ? (names.next().value ?? part.value) : part.value,
    ),
  );
  return renderLocalizedMessage(UNSAVED_DOCS_MESSAGE, { docs });
}

const UNSAVED_DOCS_MESSAGE = msg({
  message:
    "Some edits haven't reached the server yet, so the tab didn't reload. Open {docs} to save them, then reload.",
});

function assertNeverRefusalReason(reason: never): never {
  throw new Error(`Unhandled reload refusal reason: ${JSON.stringify(reason)}`);
}

function reloadRefusalDetail(reason: ReloadRefusalReason, documentPathsToOpen: readonly string[]) {
  switch (reason) {
    case 'reconnecting':
      return msg`This tab is still reconnecting to OpenKnowledge, so it didn't reload. Try again in a moment.`;
    case 'unconfirmed':
      return msg`This tab couldn't confirm that your edits are saved, so it didn't reload. Your edits are still here.`;
    case 'not-kept-on-device':
      return msg`This tab couldn't keep your edits on this device, so it didn't reload. Copy any edits you want to keep, then reload the page.`;
    case 'unreadable-record':
      return msg`This tab can't check yet whether some edits are saved, so it didn't reload. It keeps checking, and this message changes once no edits are waiting.`;
    case 'unsaved':
      if (documentPathsToOpen.length === 0) {
        return msg`Some edits haven't reached the server yet, so the tab didn't reload. Your edits are still here. Check your connection, then try again.`;
      }
      return unsavedDocsDetail(documentPathsToOpen);
    default:
      return assertNeverRefusalReason(reason);
  }
}

export interface StaleTabNotice {
  readonly drifted: boolean;
  readonly body: MessageDescriptor;
}

function serverVersionNotices(listener: (notice: StaleTabNotice) => void): () => void {
  return subscribeServerVersionChange((change) =>
    listener({ drifted: change.drifted, body: staleTabReloadBodyMessage(change) }),
  );
}

export function installStaleTabReloadPrompt(opts: {
  bridge: OkDesktopBridge | undefined;
  waitForSavedWork: () => Promise<SavedWorkResult>;
  watchForSavedWork: (onSaved: () => void) => () => void;
  documentPathsToOpen: () => readonly string[];
  unsavedWorkReport: () => UnsavedWorkReport;
  reload: () => void;
  notices?: (listener: (notice: StaleTabNotice) => void) => () => void;
}): (() => void) | undefined {
  if (opts.bridge) return undefined;

  let latest: StaleTabNotice | null = null;
  let stopWatching = () => {};

  const stopRefusal = (): void => {
    stopWatching();
    stopWatching = () => {};
  };

  let saving = false;
  let shown: Parameters<typeof staleTabReloadPrompt.publish>[0] = null;
  const publish = (next: typeof shown): void => {
    shown = next;
    staleTabReloadPrompt.publish(next);
  };

  const showPrompt = (
    notice: StaleTabNotice,
    refusal?: {
      readonly reason: ReloadRefusalReason;
      readonly documentPathsToOpen: readonly string[];
    },
  ): void => {
    publish({
      body: notice.body,
      detail:
        refusal === undefined
          ? msg`Reload this tab to bring it up to date. Your edits are saved before it reloads.`
          : reloadRefusalDetail(refusal.reason, refusal.documentPathsToOpen),
      action:
        refusal?.reason === 'not-kept-on-device'
          ? { kind: 'retry', label: msg`Try again` }
          : { kind: 'act', label: msg`Reload` },
      busy: saving,
      onAction: () => {
        void reloadWhenSaved();
      },
      onDismiss: () => {
        if (saving) return;
        stopRefusal();
        publish(null);
      },
    });
  };

  const reloadWhenSaved = async (): Promise<void> => {
    if (saving) return;
    saving = true;
    stopRefusal();
    if (shown !== null) publish({ ...shown, busy: true });
    const savingId = toast.show({
      title: t`Saving your edits before reloading…`,
      lifetime: { kind: 'loading' },
    });
    let result: SavedWorkResult | ReloadRefusalReason;
    let failure: { errorName: string; errorMessage: string } | undefined;
    try {
      result = await opts.waitForSavedWork();
    } catch (err) {
      result = err instanceof DeviceSaveError ? 'not-kept-on-device' : 'unconfirmed';
      failure = {
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
    toast.clear(savingId);
    saving = false;
    if (result === 'saved') {
      opts.reload();
      return;
    }
    const documentPathsToOpen = opts.documentPathsToOpen();
    const unsaved = opts.unsavedWorkReport();
    const reason: ReloadRefusalReason =
      result === 'unsaved' &&
      unsaved.sources.length > 0 &&
      unsaved.sources.every((source) => source === 'unreadable-record')
        ? 'unreadable-record'
        : result;
    console.warn(
      JSON.stringify({
        event: 'ok-stale-tab-reload-withheld',
        reason,
        docsToOpenCount: documentPathsToOpen.length,
        sources: unsaved.sources,
        documentPaths: unsaved.documentPaths,
        ...failure,
      }),
    );
    const refusedFor = latest;
    if (!refusedFor?.drifted) {
      publish(null);
      return;
    }
    showPrompt(refusedFor, { reason, documentPathsToOpen });
    if (reason === 'unconfirmed' || reason === 'not-kept-on-device') return;
    stopWatching = opts.watchForSavedWork(() => {
      stopWatching = () => {};
      if (latest === refusedFor) showPrompt(refusedFor);
    });
  };

  const unsubscribe = (opts.notices ?? serverVersionNotices)((notice) => {
    latest = notice;
    stopRefusal();
    if (notice.drifted) {
      showPrompt(notice);
    } else {
      publish(null);
    }
  });
  return () => {
    unsubscribe();
    stopRefusal();
  };
}
