import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { installClientFetchWrapper } from './client-fetch';
import type { OkDesktopBridge } from './desktop-bridge-types';
import { connectLocalApi } from './local-api-client';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_SERVER = 'http://127.0.0.1:4100';

function stubFetch(answer: unknown) {
  const seen: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init: RequestInit) => {
      seen.push({ url: String(url), init });
      return Response.json(answer);
    }),
  );
  return seen;
}

function attachDesktop() {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} } as unknown as OkDesktopBridge,
  });
}

function showLocalBrain() {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: LOCAL_SERVER,
    name: 'kb',
    folder: '/kb',
  });
}

function showCloudBrain() {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example.test')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1')),
    },
    name: 'Cloud kb',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('connectLocalApi', () => {
  test('the desktop app calls its local server, and a Cloud brain has none', async () => {
    const seen = stubFetch({ accepted: 0 });
    attachDesktop();
    showLocalBrain();
    await (await connectLocalApi({ validation: 'full' }))?.clientLogs.submit({ entries: [] });
    expect(seen.map(({ url }) => url)).toEqual([`${LOCAL_SERVER}/v1/local/client-logs/submit`]);
    expect(new Headers(seen[0]?.init.headers).get('openknowledge-brain-id')).toBe(
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    );
    showCloudBrain();
    await expect(connectLocalApi({ validation: 'full' })).resolves.toBeUndefined();
  });

  test('the desktop app sends its client kind on every local call, the header its Origin-less fetches are admitted by', async () => {
    const seen = stubFetch({});
    attachDesktop();
    showLocalBrain();
    installClientFetchWrapper();
    await (await connectLocalApi({ validation: 'full' }))?.metrics.reconciliation.get();
    await (
      await connectLocalApi({ validation: 'full', keepalive: true })
    )?.metrics.reconciliation.get();
    expect(seen.map(({ url }) => url)).toEqual([
      `${LOCAL_SERVER}/v1/local/metrics/reconciliation`,
      `${LOCAL_SERVER}/v1/local/metrics/reconciliation`,
    ]);
    for (const { init } of seen) {
      expect(new Headers(init.headers).get('openknowledge-connection-type')).toMatch(/\S/);
    }
  });
});
