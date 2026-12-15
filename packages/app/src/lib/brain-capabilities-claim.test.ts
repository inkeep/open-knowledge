import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const FIRST = '6a180af0-2b4b-4a53-8c3e-ef94e501a212';
const SECOND = '6a180af0-2b4b-4a53-8c3e-ef94e501a213';

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Invalid fixture identity');
  return value;
}

function browser(pathname = '/') {
  return Object.assign(new EventTarget(), {
    location: { pathname, origin: 'http://localhost', protocol: 'http:' },
  });
}

const LOCAL_IDENTITY = {
  id: 'person',
  displayName: 'Person',
  displayEmail: 'person@example.com',
  source: 'synthesized',
};

function serveConfig(config: Record<string, unknown>): void {
  vi.stubGlobal('fetch', async () => Response.json({ ...config, localIdentity: LOCAL_IDENTITY }));
}

test('the first applied folder brain stays pinned across resets and later config answers', async () => {
  vi.stubGlobal('window', browser());
  const { fetchApiConfig } = await import('./api-config');
  const { switchBrainScope } = await import('./brain-scope');
  const { getCollaborationBrainId } = await import('./brain-capabilities');
  serveConfig({ projectId: FIRST, singleFile: false });
  expect((await fetchApiConfig()).status).toBe('ok');
  switchBrainScope({ brainPath: null });
  serveConfig({ projectId: SECOND, singleFile: false });
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getCollaborationBrainId(false)).toBe(FIRST);
  serveConfig({});
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getCollaborationBrainId(false)).toBe(FIRST);
  expect(getCollaborationBrainId(true)).toBeUndefined();
});

test('a single-file config answer pins no brain', async () => {
  vi.stubGlobal('window', browser());
  const { fetchApiConfig } = await import('./api-config');
  const { getCollaborationBrainId } = await import('./brain-capabilities');
  serveConfig({ projectId: FIRST, singleFile: true });
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getCollaborationBrainId(false)).toBeUndefined();
});

test.each(['cloud', 'desktop'] as const)(
  '%s pages cannot pin a browser-local brain',
  async (host) => {
    const { pinBrowserLocalBrainId, getCollaborationBrainId } = await import(
      './brain-capabilities'
    );
    pinBrowserLocalBrainId(
      FIRST,
      host === 'cloud' ? browser(`/brains/${FIRST}`) : { okDesktop: {} },
    );
    expect(getCollaborationBrainId(false, browser())).toBeUndefined();
  },
);

test('only a shown local brain or a pinned browser-local brain supplies the claim', async () => {
  const { getCollaborationBrainId, pinBrowserLocalBrainId } = await import('./brain-capabilities');
  const { enterBrain, enterLoneFile, switchBrainScope } = await import('./brain-scope');
  const desktop = { okDesktop: {} };
  expect(getCollaborationBrainId(false, desktop)).toBeUndefined();
  enterBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(FIRST)) },
    server: 'http://127.0.0.1:5173',
    name: 'First brain',
    folder: '/fixture/first',
  });
  expect(getCollaborationBrainId(false, desktop)).toBe(FIRST);
  expect(getCollaborationBrainId(true, desktop)).toBeUndefined();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'account' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(SECOND)),
    },
    name: 'Cloud brain',
  });
  expect(getCollaborationBrainId(false, desktop)).toBeUndefined();
  enterLoneFile(
    {
      origin: 'http://127.0.0.1:5173',
      path: '/fixture/note.md',
      fileName: 'note.md',
      documentName: 'note',
    },
    await loneFileDigest('/fixture/note.md'),
  );
  expect(getCollaborationBrainId(false, desktop)).toBeUndefined();
  switchBrainScope({ brainPath: null });
  expect(getCollaborationBrainId(false, browser())).toBeUndefined();
  pinBrowserLocalBrainId(FIRST, browser());
  expect(getCollaborationBrainId(false, browser())).toBe(FIRST);
  expect(getCollaborationBrainId(false, browser(`/brains/${FIRST}`))).toBe(FIRST);
  expect(getCollaborationBrainId(true, browser())).toBeUndefined();
});
