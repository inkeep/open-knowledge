import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { externalSkillLiveDocName } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const SKILL = '---\nname: handy\ndescription: Handy.\n---\n# Handy\n';

const roots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot(files: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-external-skills-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const home = join(root, 'home');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: home,
    agentThreads: { globalDir: join(home, '.openknowledge') },
  });
  closers.push(() => host.close());
  return { host, root, folder, home };
}

async function skillAt(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), SKILL);
  return dir;
}

function editExternal(host: LocalFolderHost, path: string): Promise<Response> {
  return fetch(`${host.url}/v1/local/skills/open-external`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ name: 'handy', path }),
  });
}

interface Opened {
  readonly document: Y.Doc;
  readonly scope: string | undefined;
}

function open(
  host: LocalFolderHost,
  name: string,
  headers: Record<string, string> = {},
): Promise<Opened> {
  class WithHeaders extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers });
    }
  }
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      WebSocketPolyfill: WithHeaders,
    });
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      websocketProvider,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve({ document, scope: provider.authorizedScope });
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    provider.attach();
    closers.push(() => {
      provider.destroy();
      websocketProvider.destroy();
    });
  });
}

function prepend(document: Y.Doc, text: string): void {
  document.getText('source').insert(SKILL.indexOf('# Handy'), text);
}

async function eventually<T>(read: () => Promise<T>, expected: T): Promise<void> {
  const deadline = Date.now() + 10_000;
  let last = await read();
  while (last !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    last = await read();
  }
  expect(last).toBe(expected);
}

test('an outside change to an open skill outside the folder shows up live with no notice', async () => {
  const { host, root } = await boot();
  const home = await skillAt(join(root, 'home', '.claude', 'skills', 'handy'));
  expect((await editExternal(host, home)).status).toBe(200);
  const { document } = await open(host, externalSkillLiveDocName('handy'));
  expect(document.getText('source').toString()).toBe(SKILL);

  const outside = `${SKILL}\nChanged outside.\n`;
  await writeFile(join(home, 'SKILL.md'), outside);

  await eventually(async () => document.getText('source').toString(), outside);
  const notices = (await (
    await fetch(`${host.url}/v1/local/doc-notices`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    })
  ).json()) as {
    items: Array<{ path: string }>;
  };
  expect(
    notices.items.filter((notice) => notice.path === externalSkillLiveDocName('handy')),
  ).toEqual([]);
});

test('a skill outside the folder opens for editing and its edits reach the skill file', async () => {
  const { host, root } = await boot();
  const home = await skillAt(join(root, 'home', '.claude', 'skills', 'handy'));

  const opened = await editExternal(host, home);
  expect([opened.status, await opened.json()]).toEqual([
    200,
    { path: join(home, 'SKILL.md'), id: null },
  ]);
  const { document, scope } = await open(host, externalSkillLiveDocName('handy'));
  expect(scope).toBe('read-write');
  expect(document.getText('source').toString()).toBe(SKILL);

  prepend(document, 'Edited here.\n\n');

  await eventually(
    () => readFile(join(home, 'SKILL.md'), 'utf8'),
    SKILL.replace('# Handy', 'Edited here.\n\n# Handy'),
  );
}, 60_000);

test("a skill inside the folder opens the brain's own document", async () => {
  const { host, folder } = await boot({ 'tools/handy/SKILL.md': SKILL });

  const opened = await editExternal(host, join(folder, 'tools', 'handy'));

  const id = host.localBrain.storage.docRegistry.idForPath(
    storedDocumentPath('tools/handy/SKILL.md'),
  );
  expect(id).toEqual(expect.any(String));
  expect([opened.status, await opened.json()]).toEqual([200, { path: 'tools/handy/SKILL.md', id }]);
  const { document } = await open(host, 'tools/handy/SKILL.md');
  expect(document.getText('source').toString()).toBe(SKILL);
}, 60_000);

test('a skill inside the folder that the brain leaves out is refused', async () => {
  const { host, folder } = await boot({
    '.gitignore': 'ignored/\n',
    'ignored/handy/SKILL.md': SKILL,
  });

  const opened = await editExternal(host, join(folder, 'ignored', 'handy'));

  expect(opened.status).toBe(400);
  expect(opened.headers.get('content-type')).toBe('application/json');
  expect(opened.headers.has('retry-after')).toBe(false);
  expect(await opened.json()).toEqual({
    code: 'EXCLUDED_FROM_BRAIN',
    message:
      "This skill is inside the brain, but the brain's ignore rules leave its SKILL.md out, so it can only be previewed. To edit it here, remove it from .gitignore.",
  });
}, 60_000);
