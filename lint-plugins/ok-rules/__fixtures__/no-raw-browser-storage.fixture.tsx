import {
  bindPersistedWrite,
  readPersisted,
} from '../../../packages/app/src/lib/data/persisted-resources';
import * as resources from '../../../packages/app/src/lib/data/persisted-resources';
import { bindPersistedWrite as bindWrite } from '@/lib/data/persisted-resources';
import { readPersistedState } from '../../../packages/app/src/lib/subscribe-card-store';
import { computeInitials } from '../../../packages/core/src/utils/identity';
import type { readPersisted as readPersistedType } from '../../../packages/app/src/lib/data/persisted-resources';
import { localStorage as importedStore } from './fake-storage';
import { readPersisted as unrelatedRead } from './unrelated-resources';

declare const reasonFromElsewhere: string;
declare const resourceSchema: unknown;
declare const brain: { host: 'device'; brainId: string };
declare function onChange(event: Event): void;

export function webStorageGlobals() {
  localStorage.getItem('ok-a-v1');
  sessionStorage.setItem('ok-a-v1', '1');
  return typeof localStorage === 'undefined';
}

export function webStorageMembers() {
  window.localStorage.getItem('ok-a-v1');
  globalThis.sessionStorage.removeItem('ok-a-v1');
  window?.localStorage?.setItem('ok-a-v1', '1');
  window['localStorage'].clear();
  window[`sessionStorage`].clear();
  parent.localStorage.key(0);
  const w = window;
  return w.localStorage.length;
}

export function webStorageHandedOn() {
  const { localStorage: store } = window;
  const { sessionStorage } = globalThis;
  const handles = { localStorage: store };
  return [sessionStorage, handles];
}

export function webStorageNamedAsStrings() {
  const area = 'localStorage';
  const present = 'sessionStorage' in window;
  return [window[area], present, Reflect.get(window, `localStorage`)];
}

export function webStorageEvents() {
  window.addEventListener('storage', onChange);
  window.removeEventListener('storage', onChange);
  window.onstorage = onChange;
  addEventListener('storage', onChange);
}

export function nameTakingWrappers() {
  readPersisted('ok-new-resource-v1', resourceSchema);
  bindPersistedWrite('ok-new-resource-v1', 60_000, () => null);
  resources.readPersisted('ok-other-resource-v1', resourceSchema);
  bindWrite('ok-third-resource-v1', 60_000, () => null);
  const read = readPersisted;
  return [read, import('../../../packages/app/src/lib/data/persisted-resources')];
}

export { bindPersistedWrite } from '../../../packages/app/src/lib/data/persisted-resources';

export const missingReason = { per: 'app' };
export const emptyReason = { per: 'app', because: '' };
export const blankReason = { per: 'app', because: '   ' };
export const computedReason = { per: 'app', because: reasonFromElsewhere };

export function localNamesThatShadowTheGlobals(localStorage: Storage) {
  localStorage.getItem('ok-a-v1');
  const sessionStorage = new Map<string, string>();
  sessionStorage.set('ok-a-v1', '1');
  return importedStore.getItem('ok-a-v1');
}

type StorageType = typeof localStorage;
interface StorageHolder {
  localStorage: StorageType;
  area: 'localStorage' | 'sessionStorage';
}

export function storageKindsNotYetInTheRule(holder: StorageHolder) {
  indexedDB.open('ok-db');
  caches.open('ok-cache');
  document.cookie = 'ok=1';
  navigator.storage.estimate();
  return holder;
}

export function adjacentShapesThatAreNotStorage() {
  const label = 'local';
  console.warn('localStorage is unavailable in this window');
  window.addEventListener('resize', onChange);
  window.sessionId.toString();
  const settings = { storage: 'disk', sessionStorageKey: 'x' };
  return [label, settings];
}

export function adjacentImportsThatAreNotWrappers() {
  readPersistedState();
  computeInitials('Ada Lovelace');
  unrelatedRead('ok-a-v1');
  const wrapperType: typeof readPersistedType | null = null;
  return wrapperType;
}

export const scopedName = { per: 'brain', brain };
export const statedReason = { per: 'app', because: 'one look for every brain and account' };
export * from '../../../packages/app/src/lib/data/persisted-resources';
