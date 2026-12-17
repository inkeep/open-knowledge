import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadAssetText } from './asset-text-client';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { installOfflineAssetFallback, saveOfflineAsset } from './offline-assets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function showCloudBrain(brainId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://app.openknowledge.com')),
        accountId: 'usr_1',
      },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: 'usr_1',
    displayName: 'usr_1',
    displayEmail: '',
    display_name: 'usr_1',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

const realFetch = window.fetch;
const originalUrl = window.location.href;
const originalState: unknown = window.history.state;
let uninstall: (() => void) | null = null;
let offline = false;
const served = new Map<string, Uint8Array<ArrayBuffer>>();
const requested: string[] = [];

let brainId = '';

beforeEach(() => {
  brainId = crypto.randomUUID();
  showCloudBrain(brainId);
  offline = false;
  served.clear();
  requested.length = 0;
  window.history.replaceState(null, '', `/brains/${brainId}/`);
  const beneath = window.fetch;
  const download = `/v1/brains/${brainId}/assets/download`;
  window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.href);
    requested.push(url.pathname);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method.toUpperCase() !== 'GET' || url.pathname !== download) return beneath(input, init);
    if (offline) throw new TypeError('Failed to fetch');
    const bytes = served.get(url.searchParams.get('path') ?? '');
    const response =
      bytes === undefined
        ? new Response('Not found', { status: 404 })
        : new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  }) as typeof fetch;
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  window.fetch = realFetch;
  window.history.replaceState(originalState, '', originalUrl);
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

async function savedForOffline(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  served.set(path, bytes);
  expect(await saveOfflineAsset({ path, version: 'v1', size: bytes.byteLength })).toBe('cached');
}

describe('a stored text file read on the cloud while offline', () => {
  test('an extensionless or code file of the text class opens from its saved copy', async () => {
    await savedForOffline('Makefile', new TextEncoder().encode('all:\n\techo ok\n'));
    await savedForOffline('src/a.ts', new TextEncoder().encode('export const a = 1;\n'));
    uninstall = installOfflineAssetFallback();
    offline = true;
    requested.length = 0;

    const signal = new AbortController().signal;
    expect(await loadAssetText('Makefile', signal, { version: 'v1' })).toEqual({
      ok: true,
      text: 'all:\n\techo ok\n',
    });
    expect(await loadAssetText('src/a.ts', signal, { version: 'v1' })).toEqual({
      ok: true,
      text: 'export const a = 1;\n',
    });
    expect(
      requested.filter((path) => path === `/v1/brains/${brainId}/assets/download`),
    ).toHaveLength(2);
  });

  test('a saved copy whose bytes are not text still reads as not text', async () => {
    await savedForOffline('bin/blob.txt', new Uint8Array([0x61, 0x00, 0x62]));
    uninstall = installOfflineAssetFallback();
    offline = true;

    expect(await loadAssetText('bin/blob.txt', new AbortController().signal)).toEqual({
      ok: false,
      refusal: 'not_text',
    });
  });

  test('a file with no saved copy fails as the network failure it is', async () => {
    uninstall = installOfflineAssetFallback();
    offline = true;

    await expect(loadAssetText('src/unsaved.ts', new AbortController().signal)).rejects.toThrow(
      'Failed to fetch',
    );
  });
});
