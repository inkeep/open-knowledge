import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentPathOf, fetchBrainListing } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

type Booted = LocalFolderHost;

const LATIN1_MARKDOWN = Buffer.from('# Caf\xe9 notes\n\nR\xe9sum\xe9 in Latin-1.\n', 'latin1');

describe('a local brain folder holding a Markdown file that is not UTF-8', () => {
  let root: string;
  let folder: string;
  let server: Booted | undefined;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ok-markdown-not-utf8-')));
    await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    folder = join(root, 'notes');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, 'notes.md'), '# Notes\n');
    await writeFile(join(folder, '.openknowledge/config.yml'), '');
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function boot(): Promise<Booted> {
    server = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
    await server.opening;
    return server;
  }

  async function treeItems(running: Booted) {
    return (await fetchBrainListing(running.url, { recursive: true })).items;
  }

  async function sidebarChildren(running: Booted) {
    return (await fetchBrainListing(running.url, { recursive: false })).items;
  }

  async function livePageNames(running: Booted): Promise<string[]> {
    return (
      await running.localBrain.project.db.query<{ name: string }>(
        'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows
      .map((row) => row.name)
      .sort();
  }

  test('the brain opens and lists the file as a file, not a page, with its bytes untouched', async () => {
    await writeFile(join(folder, 'latin1.md'), LATIN1_MARKDOWN);
    const running = await boot();

    expect(await treeItems(running)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'asset', path: 'latin1.md', size: LATIN1_MARKDOWN.length }),
        expect.objectContaining({ kind: 'document', path: 'notes.md' }),
      ]),
    );
    expect((await treeItems(running)).some((item) => documentPathOf(item) === 'latin1')).toBe(
      false,
    );
    expect(await sidebarChildren(running)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'asset', path: 'latin1.md' }),
        expect.objectContaining({ kind: 'document', path: 'notes.md' }),
      ]),
    );
    expect(await livePageNames(running)).toEqual(['notes.md']);
    expect(await readFile(join(folder, 'latin1.md'))).toEqual(LATIN1_MARKDOWN);
  });

  test('one written while the brain runs is listed as a file and raises no conflict', async () => {
    const running = await boot();
    await writeFile(join(folder, 'later.md'), LATIN1_MARKDOWN);
    const pass = await running.localBrain.files.reconcile();

    expect(pass.conflicts).toEqual([]);
    await vi.waitFor(
      async () => {
        expect(await treeItems(running)).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: 'asset', path: 'later.md' })]),
        );
        expect(await sidebarChildren(running)).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: 'asset', path: 'later.md' })]),
        );
      },
      { timeout: 15_000, interval: 250 },
    );
    expect(await livePageNames(running)).toEqual(['notes.md']);
    expect(await readFile(join(folder, 'later.md'))).toEqual(LATIN1_MARKDOWN);
  });

  test('once the file is saved as UTF-8 it becomes a page', async () => {
    await writeFile(join(folder, 'latin1.md'), LATIN1_MARKDOWN);
    const running = await boot();
    await writeFile(join(folder, 'latin1.md'), '# Café notes\n');
    await running.localBrain.files.reconcile();

    await vi.waitFor(
      async () => {
        const items = await treeItems(running);
        expect(items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: 'document', path: 'latin1.md' }),
          ]),
        );
        expect(items.some((item) => item.kind === 'asset' && item.path === 'latin1.md')).toBe(
          false,
        );
      },
      { timeout: 15_000, interval: 250 },
    );
    expect(await livePageNames(running)).toEqual(['latin1.md', 'notes.md']);
  });
});
