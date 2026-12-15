import { type ScopedStorageScope, storageName } from '@inkeep/openknowledge-core/names';

export type BrowserStorageScope =
  | ScopedStorageScope
  | { readonly per: 'app'; readonly because: string };

export interface StoredItem {
  read(): string | null;
  write(value: string): boolean;
  remove(): boolean;
  watch(onChange: (value: string | null) => void): () => void;
}

export interface WebStorageItem extends StoredItem {
  readOrThrow(): string | null;
}

type WebStorageArea = 'localStorage' | 'sessionStorage';

function rethrowUnlessRefusedByBrowser(error: unknown): void {
  if (!(error instanceof DOMException)) throw error;
}

function webStorageItem(
  area: WebStorageArea,
  base: string,
  scope: BrowserStorageScope,
): WebStorageItem | undefined {
  const name = storageName(base, scope.per === 'app' ? { per: 'app' } : scope);
  if (name === undefined) return undefined;
  const readOrThrow = () => globalThis[area].getItem(name);
  return {
    readOrThrow,
    read() {
      try {
        return readOrThrow();
      } catch (error) {
        rethrowUnlessRefusedByBrowser(error);
        return null;
      }
    },
    write(value) {
      try {
        globalThis[area].setItem(name, value);
        return true;
      } catch (error) {
        rethrowUnlessRefusedByBrowser(error);
        return false;
      }
    },
    remove() {
      try {
        globalThis[area].removeItem(name);
        return true;
      } catch (error) {
        rethrowUnlessRefusedByBrowser(error);
        return false;
      }
    },
    watch(onChange) {
      const listener = (event: StorageEvent) => {
        if (event.storageArea !== globalThis[area]) return;
        if (event.key === null) onChange(null);
        else if (event.key === name) onChange(event.newValue);
      };
      globalThis.addEventListener('storage', listener);
      return () => globalThis.removeEventListener('storage', listener);
    },
  };
}

export function localStorageNames(): readonly string[] {
  try {
    const store = globalThis.localStorage;
    return Array.from({ length: store.length }, (_, index) => store.key(index)).filter(
      (name): name is string => name !== null,
    );
  } catch (error) {
    rethrowUnlessRefusedByBrowser(error);
    return [];
  }
}

export function localItem(
  base: string,
  scope: Extract<BrowserStorageScope, { readonly per: 'app' }>,
): WebStorageItem;
export function localItem(base: string, scope: BrowserStorageScope): WebStorageItem | undefined;
export function localItem(base: string, scope: BrowserStorageScope): WebStorageItem | undefined {
  return webStorageItem('localStorage', base, scope);
}

export function sessionItem(
  base: string,
  scope: Extract<BrowserStorageScope, { readonly per: 'app' }>,
): WebStorageItem;
export function sessionItem(base: string, scope: BrowserStorageScope): WebStorageItem | undefined;
export function sessionItem(base: string, scope: BrowserStorageScope): WebStorageItem | undefined {
  return webStorageItem('sessionStorage', base, scope);
}
