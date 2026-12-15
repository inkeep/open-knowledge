import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { withBrainActionScope } from '@inkeep/openknowledge-server/brain-action-authority';
import { expect, type TestContext, test } from 'vitest';
import {
  call,
  changeFolderOnDisk,
  documentContent,
  makeFolderHostSandbox,
  trashedPaths,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SETTLE_MS = 10_000;
const POLL = { timeout: 10_000 } as const;
const MODES = ['while running', 'while stopped'] as const;

type Mode = (typeof MODES)[number];

async function bootBrain(
  files: Readonly<Record<string, string>>,
  onTestFinished: TestContext['onTestFinished'],
) {
  const sandbox = await makeFolderHostSandbox(files);
  onTestFinished(() => sandbox.close());
  let host = await sandbox.start();
  await host.opening;
  expect(await host.settleProjection(SETTLE_MS)).toBe(true);
  return {
    folder: sandbox.folder,
    host: () => host,
    async changeOutside(mode: Mode, ...steps: ((folder: string) => void)[]) {
      if (mode === 'while stopped') await host.close();
      await changeFolderOnDisk(steps.map((step) => () => step(sandbox.folder)));
      if (mode === 'while stopped') {
        host = await sandbox.start();
        await host.opening;
      }
    },
    async settled() {
      expect(await host.settleProjection(SETTLE_MS)).toBe(true);
    },
    read: (relPath: string) => readFile(join(sandbox.folder, relPath), 'utf8'),
    onDisk: () =>
      readdirSync(sandbox.folder, { recursive: true, encoding: 'utf8' })
        .map((relPath) => relPath.split(sep).join('/'))
        .filter((relPath) => relPath.split('/')[0] !== '.openknowledge')
        .sort(),
    catalogFolders: () =>
      host.localBrain.storage.docRegistry
        .folderGraph()
        .map((entry) => entry.path)
        .filter((path) => path !== '')
        .sort(),
  };
}

function pageId(host: LocalFolderHost, name: DocumentPath) {
  return host.localBrain.storage.docRegistry.idForPath(name);
}

function attachmentId(host: LocalFolderHost, path: string) {
  return host.localBrain.storage.docRegistry.resolveAssetPath(path)?.assetId;
}

async function rootFolderId(host: LocalFolderHost, name: string) {
  const { rows } = await host.localBrain.project.db.query<{ folder_id: string }>(
    'SELECT folder_id FROM folders WHERE name = ? AND parent_folder_id IS NULL AND deleted_at IS NULL',
    [name],
  );
  return rows[0]?.folder_id;
}

async function tripIdentities(host: LocalFolderHost, folder: string) {
  return {
    folder: await rootFolderId(host, folder),
    page: pageId(host, storedDocumentPath(`${folder}/notes.md`)),
    attachment: attachmentId(host, `${folder}/pic.png`),
  };
}

function nestedIdentities(host: LocalFolderHost, folder: string) {
  return {
    page: pageId(host, storedDocumentPath(`${folder}/days/day.md`)),
    attachment: attachmentId(host, `${folder}/days/photo.png`),
  };
}

async function backlinkSources(host: LocalFolderHost, path: string): Promise<string[]> {
  const { status, body } = await call(
    host,
    'GET',
    `links/backlinks?path=${encodeURIComponent(path)}`,
  );
  if (status !== 200) return [];
  return body.items.map((entry: { path: string }) => entry.path);
}

for (const mode of MODES) {
  test(`a folder renamed ${mode} keeps its folder, page and attachment and leaves no trash entry`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'trip/notes.md': '![Map](pic.png)\n',
        'trip/pic.png': 'image bytes',
        'trip/days/day.md': '![Map](../pic.png)\n',
        'trip/days/photo.png': 'photo bytes',
        'ref.md':
          '[notes](trip/notes.md)\n\n<img src="trip/days/photo.png" />\n\n[all trips](trip/)\n\n[trip](trip)\n',
      },
      onTestFinished,
    );
    const before = await tripIdentities(brain.host(), 'trip');
    const nestedBefore = nestedIdentities(brain.host(), 'trip');
    expect(Object.values({ ...before, ...nestedBefore }).every(Boolean)).toBe(true);

    await brain.changeOutside(mode, (folder) =>
      renameSync(join(folder, 'trip'), join(folder, 'journey')),
    );

    await expect.poll(() => attachmentId(brain.host(), 'journey/pic.png'), POLL).toBeDefined();
    await brain.settled();
    expect(await tripIdentities(brain.host(), 'journey')).toEqual(before);
    expect(nestedIdentities(brain.host(), 'journey')).toEqual(nestedBefore);
    expect(await trashedPaths(brain.host())).toEqual([]);
    expect(await brain.read('ref.md')).toBe(
      '[notes](journey/notes.md)\n\n<img src="journey/days/photo.png" />\n\n[all trips](journey/)\n\n[trip](journey)\n',
    );
    expect(await brain.read('journey/notes.md')).toBe('![Map](pic.png)\n');
    expect(await brain.read('journey/days/day.md')).toBe('![Map](../pic.png)\n');
    await brain.settled();
    expect(existsSync(join(brain.folder, 'trip'))).toBe(false);
    expect(await tripIdentities(brain.host(), 'journey')).toEqual(before);
    expect(nestedIdentities(brain.host(), 'journey')).toEqual(nestedBefore);
    expect(await trashedPaths(brain.host())).toEqual([]);
    expect(brain.onDisk()).toEqual([
      'journey',
      'journey/days',
      'journey/days/day.md',
      'journey/days/photo.png',
      'journey/notes.md',
      'journey/pic.png',
      'ref.md',
    ]);
    expect(brain.catalogFolders()).toEqual(['journey', 'journey/days']);
  });

  test(`a folder deleted ${mode} goes to the trash and its links are left alone`, async ({
    onTestFinished,
  }) => {
    const ref = '[notes](trip/notes.md)\n\n<img src="trip/pic.png" />\n';
    const brain = await bootBrain(
      { 'trip/notes.md': '# Notes\n', 'trip/pic.png': 'image bytes', 'ref.md': ref },
      onTestFinished,
    );

    await brain.changeOutside(mode, (folder) => rmSync(join(folder, 'trip'), { recursive: true }));

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('trip/notes.md')), POLL)
      .toBeUndefined();
    await brain.settled();
    expect(await trashedPaths(brain.host())).toContain('trip');
    expect(attachmentId(brain.host(), 'trip/pic.png')).toBeUndefined();
    expect(await brain.read('ref.md')).toBe(ref);
  });

  test(`an image deleted ${mode} leaves its links alone`, async ({ onTestFinished }) => {
    const ref = '<img src="pic.png" />\n';
    const brain = await bootBrain({ 'pic.png': 'image bytes', 'ref.md': ref }, onTestFinished);

    await brain.changeOutside(mode, (folder) => rmSync(join(folder, 'pic.png')));

    await expect.poll(() => attachmentId(brain.host(), 'pic.png'), POLL).toBeUndefined();
    await brain.settled();
    expect(await brain.read('ref.md')).toBe(ref);
  });

  test(`a deleted image and a new image with the same bytes ${mode} are not a move`, async ({
    onTestFinished,
  }) => {
    const ref = '<img src="pic.png" />\n';
    const brain = await bootBrain({ 'pic.png': 'image bytes', 'ref.md': ref }, onTestFinished);
    const original = attachmentId(brain.host(), 'pic.png');

    await brain.changeOutside(mode, (folder) => {
      writeFileSync(join(folder, 'other.png'), 'image bytes');
      rmSync(join(folder, 'pic.png'));
    });

    await expect.poll(() => attachmentId(brain.host(), 'other.png'), POLL).toBeDefined();
    await expect.poll(() => attachmentId(brain.host(), 'pic.png'), POLL).toBeUndefined();
    await brain.settled();
    expect(attachmentId(brain.host(), 'other.png')).not.toBe(original);
    expect(await brain.read('ref.md')).toBe(ref);
  });

  test(`a deleted page and a new page with the same bytes ${mode} are not a move`, async ({
    onTestFinished,
  }) => {
    const ref = '[page](page.md)\n';
    const brain = await bootBrain({ 'page.md': '# Page\n', 'ref.md': ref }, onTestFinished);
    const original = pageId(brain.host(), storedDocumentPath('page.md'));

    await brain.changeOutside(mode, (folder) => {
      writeFileSync(join(folder, 'next.md'), '# Page\n');
      rmSync(join(folder, 'page.md'));
    });

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('next.md')), POLL)
      .toBeDefined();
    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('page.md')), POLL)
      .toBeUndefined();
    await brain.settled();
    expect(pageId(brain.host(), storedDocumentPath('next.md'))).not.toBe(original);
    expect(await brain.read('ref.md')).toBe(ref);
  });

  test(`a deleted folder and a new folder with the same files ${mode} are not a move`, async ({
    onTestFinished,
  }) => {
    const ref = '<img src="old/pic.png" />\n';
    const brain = await bootBrain({ 'old/pic.png': 'image bytes', 'ref.md': ref }, onTestFinished);
    const original = attachmentId(brain.host(), 'old/pic.png');

    await brain.changeOutside(
      mode,
      (folder) => mkdirSync(join(folder, 'new')),
      (folder) => writeFileSync(join(folder, 'new/pic.png'), 'image bytes'),
      (folder) => rmSync(join(folder, 'old'), { recursive: true }),
    );

    await expect.poll(() => attachmentId(brain.host(), 'new/pic.png'), POLL).toBeDefined();
    await expect.poll(() => attachmentId(brain.host(), 'old/pic.png'), POLL).toBeUndefined();
    await brain.settled();
    expect(attachmentId(brain.host(), 'new/pic.png')).not.toBe(original);
    expect(await trashedPaths(brain.host())).toContain('old');
    expect(await brain.read('ref.md')).toBe(ref);
  });

  test(`links found through the link index follow a page and an image moved ${mode}`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'page.md': '# Page\n',
        'pic.png': 'image bytes',
        'ref.md': '[page](page.md)\n\n![picture](pic.png)\n',
      },
      onTestFinished,
    );
    await expect.poll(() => backlinkSources(brain.host(), 'page.md'), POLL).toEqual(['ref.md']);

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'page.md'), join(folder, 'next.md')),
      (folder) => renameSync(join(folder, 'pic.png'), join(folder, 'pic2.png')),
    );

    await expect.poll(() => attachmentId(brain.host(), 'pic2.png'), POLL).toBeDefined();
    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('next.md')), POLL)
      .toBeDefined();
    await brain.settled();
    expect(await brain.read('ref.md')).toBe('[page](next.md)\n\n![picture](pic2.png)\n');
  });

  test(`a page moved ${mode} into a deeper folder it did not come from, its old folder then deleted, rebases its own links`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'index.md': '# Home\n',
        'notes/a.md': '[home](../index.md)\n',
        'archive/2026/keep.md': '# Keep\n',
        'ref.md': '[a](notes/a.md)\n',
      },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('notes/a.md'));

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'notes/a.md'), join(folder, 'archive/2026/a.md')),
      (folder) => rmSync(join(folder, 'notes'), { recursive: true }),
    );

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('archive/2026/a.md')), POLL)
      .toBe(page);
    await brain.settled();
    expect(await brain.read('archive/2026/a.md')).toBe('[home](../../index.md)\n');
    expect(await brain.read('ref.md')).toBe('[a](archive/2026/a.md)\n');
  });

  test(`a folder moved ${mode} into another folder, with a page in it then renamed, sends links and the page's own links to the page's final name`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'index.md': '# Home\n',
        'archive/keep.md': '# Keep\n',
        'trip/notes.md': '[home](../index.md)\n',
        'ref.md': '[notes](trip/notes.md)\n',
      },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('trip/notes.md'));

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'trip'), join(folder, 'archive/journey')),
      (folder) =>
        renameSync(
          join(folder, 'archive/journey/notes.md'),
          join(folder, 'archive/journey/plan.md'),
        ),
    );

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('archive/journey/plan.md')), POLL)
      .toBe(page);
    await brain.settled();
    expect(await brain.read('ref.md')).toBe('[notes](archive/journey/plan.md)\n');
    expect(await brain.read('archive/journey/plan.md')).toBe('[home](../../index.md)\n');
  });

  test(`a folder renamed ${mode} together with a folder inside it keeps the inner folder's page and attachment and sends links to the final paths`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'a/trip/notes.md': '![Map](pic.png)\n',
        'a/trip/pic.png': 'image bytes',
        'a/trip/deep/d.md': '# Deep\n',
        'ref.md': '[notes](a/trip/notes.md)\n\n<img src="a/trip/pic.png" />\n\n[trip](a/trip/)\n',
      },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('a/trip/notes.md'));
    const attachment = attachmentId(brain.host(), 'a/trip/pic.png');

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'a'), join(folder, 'b')),
      (folder) => renameSync(join(folder, 'b/trip'), join(folder, 'b/journey')),
    );

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('b/journey/notes.md')), POLL)
      .toBe(page);
    await brain.settled();
    expect(attachmentId(brain.host(), 'b/journey/pic.png')).toBe(attachment);
    expect(await trashedPaths(brain.host())).toEqual([]);
    expect(await brain.read('ref.md')).toBe(
      '[notes](b/journey/notes.md)\n\n<img src="b/journey/pic.png" />\n\n[trip](b/journey/)\n',
    );
    expect(await brain.read('b/journey/notes.md')).toBe('![Map](pic.png)\n');
    await brain.settled();
    expect(brain.onDisk()).toEqual([
      'b',
      'b/journey',
      'b/journey/deep',
      'b/journey/deep/d.md',
      'b/journey/notes.md',
      'b/journey/pic.png',
      'ref.md',
    ]);
    expect(brain.catalogFolders()).toEqual(['b', 'b/journey', 'b/journey/deep']);
  });

  test(`three folders renamed ${mode} one inside another keep the innermost page and attachment and send links to the final paths`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      {
        'a/b/c/page.md': '![Map](pic.png)\n',
        'a/b/c/pic.png': 'image bytes',
        'ref.md': '[page](a/b/c/page.md)\n\n<img src="a/b/c/pic.png" />\n',
      },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('a/b/c/page.md'));
    const attachment = attachmentId(brain.host(), 'a/b/c/pic.png');

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'a'), join(folder, 'x')),
      (folder) => renameSync(join(folder, 'x/b'), join(folder, 'x/y')),
      (folder) => renameSync(join(folder, 'x/y/c'), join(folder, 'x/y/z')),
    );

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('x/y/z/page.md')), POLL)
      .toBe(page);
    await brain.settled();
    expect(attachmentId(brain.host(), 'x/y/z/pic.png')).toBe(attachment);
    expect(await trashedPaths(brain.host())).toEqual([]);
    expect(await brain.read('ref.md')).toBe(
      '[page](x/y/z/page.md)\n\n<img src="x/y/z/pic.png" />\n',
    );
    expect(await brain.read('x/y/z/page.md')).toBe('![Map](pic.png)\n');
    await brain.settled();
    expect(brain.onDisk()).toEqual([
      'ref.md',
      'x',
      'x/y',
      'x/y/z',
      'x/y/z/page.md',
      'x/y/z/pic.png',
    ]);
    expect(brain.catalogFolders()).toEqual(['x', 'x/y', 'x/y/z']);
  });

  test(`a page moved ${mode} into a folder renamed in the same change, its old folder then deleted, rebases its own links`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      { 'a/q.md': '# Q\n', 'c/d/p.md': '[top](../../top.md)\n', 'top.md': '# Top\n' },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('c/d/p.md'));

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'a'), join(folder, 'b')),
      (folder) => renameSync(join(folder, 'c/d/p.md'), join(folder, 'b/p.md')),
      (folder) => rmSync(join(folder, 'c'), { recursive: true }),
    );

    await expect.poll(() => pageId(brain.host(), storedDocumentPath('b/p.md')), POLL).toBe(page);
    await brain.settled();
    expect(await brain.read('b/p.md')).toBe('[top](../top.md)\n');
  });

  test(`a page moved ${mode} into a new folder inside a folder renamed in the same change, its old folder then deleted, rebases its own links`, async ({
    onTestFinished,
  }) => {
    const brain = await bootBrain(
      { 'a/q.md': '# Q\n', 'c/p.md': '[top](../top.md)\n', 'top.md': '# Top\n' },
      onTestFinished,
    );
    const page = pageId(brain.host(), storedDocumentPath('c/p.md'));

    await brain.changeOutside(
      mode,
      (folder) => renameSync(join(folder, 'a'), join(folder, 'b')),
      (folder) => mkdirSync(join(folder, 'b/new')),
      (folder) => renameSync(join(folder, 'c/p.md'), join(folder, 'b/new/p.md')),
      (folder) => rmSync(join(folder, 'c'), { recursive: true }),
    );

    await expect
      .poll(() => pageId(brain.host(), storedDocumentPath('b/new/p.md')), POLL)
      .toBe(page);
    await brain.settled();
    expect(await brain.read('b/new/p.md')).toBe('[top](../../top.md)\n');
  });
}

test('a folder renamed while stopped with one of its pages deleted keeps the rest and trashes that page', async ({
  onTestFinished,
}) => {
  const brain = await bootBrain(
    {
      'trip/notes.md': '# Notes\n',
      'trip/gone.md': '# Gone\n',
      'trip/pic.png': 'image bytes',
      'ref.md': '[notes](trip/notes.md)\n\n[gone](trip/gone.md)\n',
    },
    onTestFinished,
  );
  const before = await tripIdentities(brain.host(), 'trip');

  await brain.changeOutside(
    'while stopped',
    (folder) => rmSync(join(folder, 'trip/gone.md')),
    (folder) => renameSync(join(folder, 'trip'), join(folder, 'journey')),
  );

  await expect
    .poll(() => pageId(brain.host(), storedDocumentPath('journey/notes.md')), POLL)
    .toBeDefined();
  await brain.settled();
  expect(await tripIdentities(brain.host(), 'journey')).toEqual(before);
  expect(pageId(brain.host(), storedDocumentPath('journey/gone.md'))).toBeUndefined();
  expect(await trashedPaths(brain.host())).toEqual(['journey/gone.md']);
  expect(await brain.read('ref.md')).toBe('[notes](journey/notes.md)\n\n[gone](journey/gone.md)\n');
});

test('an open page that links to a moved image is rewritten and the moved folder’s open page is closed', async ({
  onTestFinished,
}) => {
  const brain = await bootBrain(
    {
      'trip/notes.md': '# Notes\n',
      'pic.png': 'image bytes',
      'ref.md': '[notes](trip/notes.md)\n\n<img src="pic.png" />\n',
    },
    onTestFinished,
  );
  const { hocuspocus, application } = brain.host().runtime;
  await hocuspocus.openDirectConnection('ref.md');
  await application.sessionManager.getSession('trip/notes.md', 'agent-reader', {
    displayName: 'Reader',
    colorSeed: 'reader',
  });
  expect(hocuspocus.documents.has('trip/notes.md')).toBe(true);

  await brain.changeOutside(
    'while running',
    (folder) => renameSync(join(folder, 'pic.png'), join(folder, 'pic2.png')),
    (folder) => renameSync(join(folder, 'trip'), join(folder, 'journey')),
  );

  await expect
    .poll(() => pageId(brain.host(), storedDocumentPath('journey/notes.md')), POLL)
    .toBeDefined();
  await expect.poll(() => attachmentId(brain.host(), 'pic2.png'), POLL).toBeDefined();
  await brain.settled();
  const after = '[notes](journey/notes.md)\n\n<img src="pic2.png" />\n';
  expect(await brain.read('ref.md')).toBe(after);
  expect(await documentContent(brain.host(), 'ref')).toBe(after);
  expect(hocuspocus.documents.has('trip/notes.md')).toBe(false);
  expect(
    application.sessionManager.getLiveSession('trip/notes.md', 'agent-reader'),
  ).toBeUndefined();
});

test('links follow a page renamed outside when a request starts the pass that finds it', async ({
  onTestFinished,
}) => {
  const brain = await bootBrain(
    { 'page.md': '# Page\n', 'ref.md': '[page](page.md)\n' },
    onTestFinished,
  );
  const access = { require: async () => ({ assertCurrent() {} }) };

  renameSync(join(brain.folder, 'page.md'), join(brain.folder, 'next.md'));
  await withBrainActionScope(access, () => brain.host().localBrain.files.reconcile());

  expect(pageId(brain.host(), storedDocumentPath('next.md'))).toBeDefined();
  await brain.settled();
  expect(await brain.read('ref.md')).toBe('[page](next.md)\n');
});
