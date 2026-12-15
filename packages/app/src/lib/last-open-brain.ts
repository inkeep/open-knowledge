import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { placeKey } from '@inkeep/openknowledge-core/names';
import { localItem, type StoredItem, sessionItem } from './browser-storage/web-storage';
import { accountStorageScope, workspaceStorageScope } from './storage-scope';

export interface LastOpenScope {
  readonly accountId: string;
  readonly workspaceId: string;
}

export interface LastOpenBrains {
  readonly tab: string | null;
  readonly browser: string | null;
}

function lastOpenItems({ accountId, workspaceId }: LastOpenScope) {
  const scope = workspaceStorageScope(accountId, workspaceId);
  return {
    tab: sessionItem(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.lastOpen, scope),
    browser: localItem(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.lastOpen, scope),
  };
}

function lastPlaceItem(accountId: string): StoredItem | undefined {
  return localItem(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.lastPlace, accountStorageScope(accountId));
}

function readValue(item: StoredItem | undefined): string | null {
  const value = item?.read() ?? null;
  return value === null || value.length === 0 ? null : value;
}

export function rememberLastOpenBrain(scope: LastOpenScope, brainId: string): void {
  const { tab, browser } = lastOpenItems(scope);
  tab?.write(brainId);
  browser?.write(brainId);
}

export function readLastOpenBrains(scope: LastOpenScope): LastOpenBrains {
  const { tab, browser } = lastOpenItems(scope);
  return { tab: readValue(tab), browser: readValue(browser) };
}

export function rememberedBrainOrder({ tab, browser }: LastOpenBrains): readonly string[] {
  return [tab, browser].filter((brainId) => brainId !== null);
}

export function rememberLastWorkspace(accountId: string, workspaceId: string): void {
  lastPlaceItem(accountId)?.write(workspaceId);
}

export const THIS_COMPUTER_LAST_PLACE: string = placeKey({ host: 'device' });

export function rememberThisComputerAsLastPlace(accountId: string): void {
  lastPlaceItem(accountId)?.write(THIS_COMPUTER_LAST_PLACE);
}

export function readLastWorkspace(accountId: string): string | null {
  return readValue(lastPlaceItem(accountId));
}
