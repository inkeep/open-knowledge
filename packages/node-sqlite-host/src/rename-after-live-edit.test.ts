import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

interface Editor {
  insertAfter(anchor: string, addition: string): void;
  pendingUpdates(): number;
  close(): void;
}

const POLL = { timeout: 15_000, interval: 50 };
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let folder: string;
let host: LocalFolderHost;
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const editors: Editor[] = [];

beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-rename-live-edit-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await mkdir(join(folder, 'docs'), { recursive: true });
  await writeFile(join(folder, 'notes.md'), '# Notes\n\nSee below.\n');
  await writeFile(join(folder, 'docs', 'page.md'), '# Page\n\nBefore the move.\n');
  await writeFile(join(folder, 'docs', 'pic.png'), PNG_1X1);
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  hosts.push(host);
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const editor of editors.splice(0)) editor.close();
  for (const running of hosts.splice(0)) {
    try {
      await running.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  if (failures.length > 0)
    throw new AggregateError(failures, 'a local folder host failed to shut down');
});

function openEditor(name: string, expected: string): Promise<Editor> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const source = document.getText('source');
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 15_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        if (source.toString() === expected) resolve(editor);
        else reject(new Error(`${name} opened with ${JSON.stringify(source.toString())}`));
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    const editor: Editor = {
      insertAfter(anchor, addition) {
        const at = source.toString().indexOf(anchor);
        if (at < 0) throw new Error(`${anchor} is not in ${name}`);
        source.insert(at + anchor.length, addition);
      },
      pendingUpdates: () => provider.unsyncedChanges,
      close() {
        provider.destroy();
        document.destroy();
      },
    };
    editors.push(editor);
  });
}

async function move(fromPath: string, toPath: string): Promise<unknown> {
  const { status, body } = await fileActions(host).move({ kind: 'file', fromPath, toPath });
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

async function storedHead(path: string): Promise<string | null> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status === 404) return null;
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()).content;
}

function onDisk(path: string): Promise<string | null> {
  return readFile(join(folder, path), 'utf8').catch(() => null);
}

test('a page moved right after a live edit added its image link rewrites that link', async () => {
  await host.opening;
  const editor = await openEditor('docs/page.md', '# Page\n\nBefore the move.\n');
  editor.insertAfter('Before the move.\n', '\n![](pic.png)\n');
  await expect.poll(() => editor.pendingUpdates(), POLL).toBe(0);

  await move('docs/page.md', 'archive/page.md');

  const expected = '# Page\n\nBefore the move.\n\n![](../docs/pic.png)\n';
  await expect.poll(() => storedHead('archive/page.md'), POLL).toBe(expected);
  await expect.poll(() => onDisk('archive/page.md'), POLL).toBe(expected);
  expect(await onDisk('docs/page.md')).toBeNull();
});

test('a link a live edit added to another page just before the move is rewritten', async () => {
  await host.opening;
  const editor = await openEditor('notes.md', '# Notes\n\nSee below.\n');
  editor.insertAfter('See below.\n', '\n[Page](docs/page.md)\n');
  await expect.poll(() => editor.pendingUpdates(), POLL).toBe(0);
  editor.close();

  await move('docs/page.md', 'archive/page.md');

  const expected = '# Notes\n\nSee below.\n\n[Page](archive/page.md)\n';
  await expect.poll(() => storedHead('notes.md'), POLL).toBe(expected);
  await expect.poll(() => onDisk('notes.md'), POLL).toBe(expected);
});

test('a page written to disk after boot that links to the moved page is rewritten', async () => {
  await writeFile(join(folder, 'later.md'), '# Later\n\n[Page](docs/page.md)\n');
  await expect.poll(() => storedHead('later.md'), POLL).toBe('# Later\n\n[Page](docs/page.md)\n');

  await move('docs/page.md', 'archive/page.md');

  const expected = '# Later\n\n[Page](archive/page.md)\n';
  await expect.poll(() => storedHead('later.md'), POLL).toBe(expected);
  await expect.poll(() => onDisk('later.md'), POLL).toBe(expected);
});
