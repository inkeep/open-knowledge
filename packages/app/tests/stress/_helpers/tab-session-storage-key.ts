import { parseDeviceBrainId, storageName } from '@inkeep/openknowledge-core/names';
import { ResourceIdSchemas } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';

const BOOTSTRAP_REQUEST_TIMEOUT_MS = 2_000;

const bootstrapSchema = z.object({
  projectId: ResourceIdSchemas.brain.optional(),
});

function editorTabsName(rawBrainId: string | undefined): string {
  const brainId = rawBrainId === undefined ? undefined : parseDeviceBrainId(rawBrainId);
  const name =
    brainId === undefined
      ? undefined
      : storageName('editor-tabs-v3', { per: 'brain', brain: { host: 'device', brainId } });
  if (name === undefined)
    throw new Error('the page advertises no brain, so it keeps no record of its tabs');
  return name;
}

export async function browserTabSessionStorageKey(baseURL: string): Promise<string> {
  const url = new URL('/v1/brains/local/bootstrap', baseURL);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(BOOTSTRAP_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return editorTabsName(bootstrapSchema.parse(await response.json()).projectId);
  } catch (cause) {
    throw new Error(`GET ${url.href} failed: ${String(cause)}`, { cause });
  }
}

export function savedPane(key: string) {
  const raw = window.localStorage.getItem(key);
  if (!raw) return null;
  const session = JSON.parse(raw) as {
    tabAddresses?: Record<string, string>;
    panes?: Array<{ openTabs: string[]; activeTabId: string | null; pinnedTabIds: string[] }>;
  };
  const pane = session.panes?.[0];
  if (!pane) return null;
  const address = (id: string) => session.tabAddresses?.[id] ?? id;
  return {
    openTabs: pane.openTabs.map(address),
    activeTabId: pane.activeTabId === null ? null : address(pane.activeTabId),
    pinnedTabIds: pane.pinnedTabIds.map(address),
  };
}
