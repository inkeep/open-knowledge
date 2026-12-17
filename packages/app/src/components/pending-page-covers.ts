import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PageCoverKey } from '@/components/page-header-utils';
import { registerBrainScopeReset } from '@/lib/brain-scope';

interface PendingPageCover {
  readonly file: File;
  readonly key: PageCoverKey;
  readonly valueAtPick: string | null;
  readonly uploadedUrl: string | null;
}

export interface PageCoverScope {
  readonly documentPath: string;
  readonly readValue: (key: PageCoverKey) => unknown;
}

export interface PageCoverPick {
  stillPicked(): boolean;
  uploaded(url: string): void;
  withdraw(): void;
}

export type PendingCoverPreview =
  | { readonly kind: 'picked'; readonly key: PageCoverKey; readonly file: File }
  | {
      readonly kind: 'handing-off';
      readonly key: PageCoverKey;
      readonly file: File;
      readonly url: string;
      readonly handedOff: () => void;
    };

const pending = new Map<string, PendingPageCover>();
const holders = new Map<PendingPageCover, number>();
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(() => {
  pending.clear();
  holders.clear();
  publish();
});

function slotOf(documentPath: string, key: PageCoverKey): string {
  return JSON.stringify([documentPath, key]);
}

function coverValue(raw: unknown): string | null {
  if (raw === undefined) return null;
  return typeof raw === 'string' ? raw : '';
}

function settle(documentPath: string, cover: PendingPageCover): void {
  const slot = slotOf(documentPath, cover.key);
  if (pending.get(slot) !== cover) return;
  pending.delete(slot);
  publish();
}

function hold(documentPath: string, cover: PendingPageCover): () => void {
  holders.set(cover, (holders.get(cover) ?? 0) + 1);
  return () => {
    const left = (holders.get(cover) ?? 1) - 1;
    if (left > 0) {
      holders.set(cover, left);
      return;
    }
    holders.delete(cover);
    settle(documentPath, cover);
  };
}

export function pickPageCover(scope: PageCoverScope, key: PageCoverKey, file: File): PageCoverPick {
  const slot = slotOf(scope.documentPath, key);
  let shown: PendingPageCover = {
    file,
    key,
    valueAtPick: coverValue(scope.readValue(key)),
    uploadedUrl: null,
  };
  pending.set(slot, shown);
  publish();
  const current = () => pending.get(slot) === shown;
  return {
    stillPicked: () => current() && coverValue(scope.readValue(key)) === shown.valueAtPick,
    uploaded(url) {
      if (!current()) return;
      if (coverValue(scope.readValue(key)) !== url) {
        settle(scope.documentPath, shown);
        return;
      }
      shown = { ...shown, uploadedUrl: url };
      pending.set(slot, shown);
      publish();
    },
    withdraw() {
      settle(scope.documentPath, shown);
    },
  };
}

function previewKind(cover: PendingPageCover, raw: unknown): PendingCoverPreview['kind'] | null {
  const current = coverValue(raw);
  if (cover.uploadedUrl !== null && current === cover.uploadedUrl) return 'handing-off';
  return current === cover.valueAtPick ? 'picked' : null;
}

function firstPending(
  documentPath: string | null,
  keys: readonly PageCoverKey[],
): PendingPageCover | null {
  if (documentPath === null) return null;
  for (const key of keys) {
    const cover = pending.get(slotOf(documentPath, key));
    if (cover !== undefined) return cover;
  }
  return null;
}

export function usePendingCoverPreview(
  documentPath: string | null,
  keys: readonly PageCoverKey[],
  values: Readonly<Record<string, unknown>>,
): PendingCoverPreview | null {
  const cover = useSyncExternalStore(subscribe, () => firstPending(documentPath, keys));
  const [ownHandOff, setOwnHandOff] = useState<PendingPageCover | null>(null);
  const kind = cover === null ? null : previewKind(cover, values[cover.key]);
  const superseded = cover !== null && kind === null;
  const holding = kind === 'handing-off' && ownHandOff !== cover ? cover : null;

  useEffect(() => {
    if (superseded && documentPath !== null && cover !== null) settle(documentPath, cover);
  }, [superseded, documentPath, cover]);

  useEffect(() => {
    if (holding === null || documentPath === null) return;
    return hold(documentPath, holding);
  }, [holding, documentPath]);

  if (cover === null || kind === null || ownHandOff === cover) return null;
  const { key, file, uploadedUrl } = cover;
  if (kind === 'picked' || uploadedUrl === null) return { kind: 'picked', key, file };
  return {
    kind: 'handing-off',
    key,
    file,
    url: uploadedUrl,
    handedOff: () => setOwnHandOff(cover),
  };
}
