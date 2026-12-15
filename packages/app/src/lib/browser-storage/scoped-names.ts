import {
  type ScopedStorageScope,
  storageName,
  storageNameBase,
  storageNameScope,
} from '@inkeep/openknowledge-core/names';
import { localItem, localStorageNames, type StoredItem } from './web-storage';

export function baseWithTail(base: string, tail: readonly string[]): string {
  return [base, ...tail.map(encodeURIComponent)].join(':');
}

export interface TailedItem {
  readonly item: StoredItem;
  readonly tail: readonly string[];
}

export interface ScopedItem extends TailedItem {
  readonly scope: ScopedStorageScope;
}

function tailAfter(name: string, stored: string): readonly string[] {
  return stored === name
    ? []
    : stored
        .slice(name.length + 1)
        .split(':')
        .map(decodeURIComponent);
}

export function localItemsWithBase(base: string, scope: ScopedStorageScope): readonly TailedItem[] {
  const name = storageName(base, scope);
  if (name === undefined) return [];
  const items: TailedItem[] = [];
  for (const stored of localStorageNames()) {
    if (stored !== name && !stored.startsWith(`${name}:`)) continue;
    const tail = tailAfter(name, stored);
    const item = localItem(baseWithTail(base, tail), scope);
    if (item !== undefined) items.push({ item, tail });
  }
  return items;
}

export function localItemsWithBaseInEveryScope(base: string): readonly ScopedItem[] {
  const items: ScopedItem[] = [];
  for (const stored of localStorageNames()) {
    if (storageNameBase(stored) !== base) continue;
    const scope = storageNameScope(stored);
    const name = scope === undefined ? undefined : storageName(base, scope);
    if (scope === undefined || name === undefined) continue;
    const tail = tailAfter(name, stored);
    const item = localItem(baseWithTail(base, tail), scope);
    if (item !== undefined) items.push({ item, tail, scope });
  }
  return items;
}
