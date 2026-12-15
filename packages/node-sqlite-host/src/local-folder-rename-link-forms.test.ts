import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { expect, test, vi } from 'vitest';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const SETTLE_MS = 10_000;

async function withBrain(
  files: Record<string, string>,
  run: (host: LocalFolderHost, folder: string) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-rename-link-forms-')));
  let host: LocalFolderHost | undefined;
  try {
    await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    const folder = join(root, 'notes');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge/config.yml'), '');
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(folder, path, '..'), { recursive: true });
      await writeFile(join(folder, path), content);
    }
    host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
    await run(host, folder);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function movePath(
  host: LocalFolderHost,
  target: Parameters<ReturnType<typeof fileActions>['move']>[0],
) {
  const { status, body } = await fileActions(host).move(target);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

async function settled(host: LocalFolderHost) {
  expect(await host.settleProjection(SETTLE_MS)).toBe(true);
}

test("moving a page rebases the page's own links in every form", async () => {
  const note = [
    '![](pic.png) ![dot](./pic.png) [file](spec.pdf)',
    '<img src="pic.png" />',
    '<video src="clip.mp4" poster="still.png" controls />',
    '<WikiEmbedFile src="spec.pdf" target="spec.pdf" />',
    '![[pic.png]]',
    '',
  ].join('\n');
  await withBrain(
    {
      'a/note.md': note,
      'a/pic.png': 'png',
      'a/still.png': 'png',
      'a/clip.mp4': 'mp4',
      'a/spec.pdf': 'pdf',
      'b/index.md': '# B\n',
    },
    async (host, folder) => {
      await movePath(host, { kind: 'file', fromPath: 'a/note.md', toPath: 'b/note.md' });
      await settled(host);
      expect(await readFile(join(folder, 'b/note.md'), 'utf8')).toBe(
        [
          '![](../a/pic.png) ![dot](../a/pic.png) [file](../a/spec.pdf)',
          '<img src="../a/pic.png" />',
          '<video src="../a/clip.mp4" poster="../a/still.png" controls />',
          '<WikiEmbedFile src="../a/spec.pdf" target="spec.pdf" />',
          '![[pic.png]]',
          '',
        ].join('\n'),
      );
    },
  );
}, 60000);

test('an accented, spaced file renamed twice keeps every link in every spelling', async () => {
  const names = [
    'Été à Montréal photo de famille.png',
    'Été à Montréal photo de famille 2.png',
    'Été à Montréal photo de famille 3.png',
  ];
  const linksTo = (name: string) => [
    `![raw](<${name}>)`,
    `![encoded](${encodeURIComponent(name)})`,
    `<img src="${name}" />`,
    `![[${name}]]`,
    `<WikiEmbedFile src="${encodeURIComponent(name)}" target="${name}" />`,
  ];
  const trip = [
    '---',
    `cover: photos/${names[0]}`,
    `banner: photos/${names[0].normalize('NFD')}`,
    '---',
    '',
    ...linksTo(names[0]),
    ...linksTo(names[0].normalize('NFD')),
    '',
  ].join('\n');
  await withBrain(
    { 'photos/trip.md': trip, [`photos/${names[0]}`]: 'png' },
    async (host, folder) => {
      await settled(host);
      for (const [from, to] of [
        [names[0], names[1]],
        [names[1], names[2]],
      ]) {
        const body = await movePath(host, {
          kind: 'asset',
          fromPath: `photos/${from}`,
          toPath: `photos/${to}`,
        });
        expect(body).toMatchObject({
          links: { rewritten: [{ document: { path: 'photos/trip.md' }, rewrites: 14 }] },
        });
      }
      await settled(host);
      const content = await readFile(join(folder, 'photos/trip.md'), 'utf8');
      expect(content).toContain(`cover: photos/${names[2]}\nbanner: photos/${names[2]}\n`);
      for (const stale of names.slice(0, 2)) {
        for (const spelling of [stale, stale.normalize('NFD')]) {
          expect(content).not.toContain(spelling);
          expect(content).not.toContain(encodeURIComponent(spelling));
        }
      }
    },
  );
}, 60000);

test('a local folder rename rewrites links even when a capped candidate read would refuse it', async () => {
  await withBrain(
    {
      'guides/target.md': '# Target\n',
      'notes/a.md': 'see [[guides/target]]\n',
      'notes/b.md': 'see [target](../guides/target.md)\n',
      'notes/c.md': '# unrelated\n',
    },
    async (host, folder) => {
      const corpus = host.runtime.application.documentCorpusReadService;
      const capped = vi.spyOn(corpus, 'readStoredHeadsCapped').mockResolvedValue({
        truncated: true,
      });

      const body = await movePath(host, {
        kind: 'folder',
        fromPath: 'guides',
        toPath: 'handbook',
        includeMoved: true,
      });

      expect(body).toMatchObject({
        moved: [{ fromPath: 'guides/target.md', file: { path: 'handbook/target.md' } }],
        links: {
          rewritten: [
            { document: { path: 'notes/a.md' }, rewrites: 1 },
            { document: { path: 'notes/b.md' }, rewrites: 1 },
          ],
        },
      });
      expect(capped).not.toHaveBeenCalled();
      await settled(host);
      expect(await readFile(join(folder, 'notes/a.md'), 'utf8')).toContain('[[handbook/target');
      expect(await readFile(join(folder, 'notes/b.md'), 'utf8')).toBe(
        'see [target](../handbook/target.md)\n',
      );
    },
  );
}, 60000);

test('renaming a cover image updates the cover of every page that names it', async () => {
  await withBrain(
    {
      'posts/trip.md': '---\ntitle: Trip\ncover: posts/cover.png\n---\n\n![inline](cover.png)\n',
      'posts/cover.png': 'png',
    },
    async (host, folder) => {
      await settled(host);
      const body = await movePath(host, {
        kind: 'asset',
        fromPath: 'posts/cover.png',
        toPath: 'posts/hero.png',
      });
      expect(body).toMatchObject({
        links: { rewritten: [{ document: { path: 'posts/trip.md' }, rewrites: 2 }] },
      });
      await settled(host);
      expect(await readFile(join(folder, 'posts/trip.md'), 'utf8')).toBe(
        '---\ntitle: Trip\ncover: posts/hero.png\n---\n\n![inline](hero.png)\n',
      );
    },
  );
}, 60000);
