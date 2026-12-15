import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { SYMLINK_ESCAPE_REFUSAL } from '../../server/src/content-scope-refusal.ts';
import {
  call,
  documentIdOf,
  fileActions,
  fileIdAt,
  makeFolderHostSandbox,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const PAGE = '# Page\n\nThe page text.\n';

interface LinkedPage {
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly root: string;
  readonly file: string;
  readonly target: string;
  readonly link: string;
}

const LINKS = [
  {
    link: 'a link to a file outside the folder',
    make: (file: string, target: string) => symlinkSync(target, file),
  },
  {
    link: 'a link that loops',
    make: (file: string) => symlinkSync('page.md', file),
  },
] as const;

async function pageWhoseFileBecame(
  make: (file: string, target: string) => void,
  relPath = 'page.md',
): Promise<LinkedPage> {
  const sandbox = await makeFolderHostSandbox({ [relPath]: PAGE }, 'ok-linked-page-');
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  const file = join(sandbox.folder, relPath);
  const target = join(sandbox.root, 'outside.md');
  renameSync(file, target);
  make(file, target);
  await host.localBrain.files.reconcile();
  return {
    host,
    folder: sandbox.folder,
    root: sandbox.root,
    file,
    target,
    link: readlinkSync(file),
  };
}

const move = (host: LocalFolderHost, fromPath: string, toPath: string) =>
  fileActions(host).move({ kind: 'file', fromPath, toPath });

const remove = (host: LocalFolderHost, path: string) =>
  fileActions(host).delete({ kind: 'file', path });

const moveById = (host: LocalFolderHost, id: string, path: string) =>
  call(host, 'POST', `documents/${encodeURIComponent(id)}/move`, { path });

const removeById = (host: LocalFolderHost, id: string) =>
  call(host, 'DELETE', `documents/${encodeURIComponent(id)}`);

const refusalOf = (answer: { status: number; body: { code?: string; message?: string } }) => ({
  status: answer.status,
  code: answer.body.code,
  message: answer.body.message,
});

const SOURCE_REFUSED = { status: 400, code: 'BAD_REQUEST', message: SYMLINK_ESCAPE_REFUSAL };

async function openState(host: LocalFolderHost) {
  const db = host.localBrain.project.db;
  const conflicts = await db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  const inFlight = await db.query<{ count: number }>(
    "SELECT count(*) AS count FROM pending_op WHERE op_id = 'ok:publication:v1'",
    [],
  );
  const pages = await db.query<{ name: string }>(
    "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name FROM docs WHERE deleted_at IS NULL ORDER BY name",
    [],
  );
  return {
    conflicts: conflicts.rows.map(({ reason }) => reason),
    publicationsInFlight: inFlight.rows[0]?.count,
    unsettled: await unsettledObligations(host),
    pages: pages.rows.map(({ name }) => name),
  };
}

function linkState(linked: LinkedPage) {
  return {
    isLink: lstatSync(linked.file, { throwIfNoEntry: false })?.isSymbolicLink() === true,
    readlink: readlinkSync(linked.file),
    target:
      lstatSync(linked.target, { throwIfNoEntry: false }) === undefined
        ? 'absent'
        : readFileSync(linked.target, 'utf8'),
  };
}

function regularFileText(path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return 'absent';
  if (!entry.isFile()) return entry.isSymbolicLink() ? 'link' : 'not a file';
  return readFileSync(path, 'utf8');
}

describe('a page whose file became a link outside the folder or a loop', () => {
  for (const { link, make } of LINKS) {
    test(`a page whose file became ${link} is deleted as a disk delete with nothing open, and the link and its target are left as they are`, async () => {
      const linked = await pageWhoseFileBecame(make);
      const { host } = linked;
      const before = linkState(linked);

      const passes: string[] = [];
      for (let pass = 0; pass < 2; pass += 1)
        passes.push(
          await host.localBrain.files.reconcile().then(
            () => 'ran',
            (error: unknown) => String(error),
          ),
        );

      expect({
        passes,
        link: linkState(linked),
        links: host.localBrain.storage.docRegistry.listSymlinks(),
        ...(await openState(host)),
      }).toEqual({
        passes: ['ran', 'ran'],
        link: before,
        links: [],
        conflicts: [],
        publicationsInFlight: 0,
        unsettled: [],
        pages: [],
      });
    });
  }

  test('a deleted page whose old path now holds a link outside the folder is not restored through the link, and is restored once the link is gone', async () => {
    const sandbox = await makeFolderHostSandbox({ 'page.md': PAGE }, 'ok-linked-page-');
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    const deleted = await remove(host, 'page.md');
    expect(deleted.status).toBe(200);
    for (let pass = 0; pass < 2; pass += 1) await host.localBrain.files.reconcile();
    const file = join(sandbox.folder, 'page.md');
    const target = join(sandbox.root, 'outside.md');
    writeFileSync(target, 'Outside text.\n');
    symlinkSync(target, file);
    await host.localBrain.files.reconcile();
    const restore = () =>
      call(host, 'POST', `trash/${encodeURIComponent(deleted.body.trashEntry.id)}/restore`, {});

    const refused = await restore();
    expect(
      {
        refused: refused.status >= 400 && refused.status < 500,
        link: readlinkSync(file),
        target: readFileSync(target, 'utf8'),
      },
      JSON.stringify(refused.body),
    ).toEqual({ refused: true, link: target, target: 'Outside text.\n' });

    rmSync(file);
    expect((await restore()).status).toBe(200);
    for (let pass = 0; pass < 2; pass += 1) await host.localBrain.files.reconcile();

    expect({
      restored: regularFileText(file),
      target: readFileSync(target, 'utf8'),
      ...(await openState(host)),
    }).toEqual({
      restored: PAGE,
      target: 'Outside text.\n',
      conflicts: [],
      publicationsInFlight: 0,
      unsettled: [],
      pages: ['page'],
    });
  });
});

describe('what the source admission of a rename or delete still refuses', () => {
  test('a page under a folder that became a link outside the folder can be neither renamed nor deleted, and the link is left as it is', async () => {
    const sandbox = await makeFolderHostSandbox({ 'sub/page.md': PAGE }, 'ok-linked-page-');
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    const id = await documentIdOf(host, 'sub/page.md');
    await host.localBrain.files.close();
    const sub = join(sandbox.folder, 'sub');
    const moved = join(sandbox.root, 'moved-sub');
    renameSync(sub, moved);
    symlinkSync(moved, sub);

    expect({
      move: refusalOf(await moveById(host, id, 'free.md')),
      remove: refusalOf(await removeById(host, id)),
      link: readlinkSync(sub),
      inside: readFileSync(join(moved, 'page.md'), 'utf8'),
      free: lstatSync(join(sandbox.folder, 'free.md'), { throwIfNoEntry: false }) === undefined,
    }).toEqual({
      move: SOURCE_REFUSED,
      remove: SOURCE_REFUSED,
      link: moved,
      inside: PAGE,
      free: true,
    });
  });

  test('a page under a folder that became a link that loops can be neither renamed nor deleted, and the link is left as it is', async () => {
    const sandbox = await makeFolderHostSandbox({ 'sub/page.md': PAGE }, 'ok-linked-page-');
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    const id = await documentIdOf(host, 'sub/page.md');
    await host.localBrain.files.close();
    const sub = join(sandbox.folder, 'sub');
    renameSync(sub, join(sandbox.root, 'moved-sub'));
    symlinkSync('sub', sub);

    expect({
      move: refusalOf(await moveById(host, id, 'free.md')),
      remove: refusalOf(await removeById(host, id)),
      link: readlinkSync(sub),
      moved: readFileSync(join(sandbox.root, 'moved-sub', 'page.md'), 'utf8'),
      free: lstatSync(join(sandbox.folder, 'free.md'), { throwIfNoEntry: false }) === undefined,
    }).toEqual({
      move: SOURCE_REFUSED,
      remove: SOURCE_REFUSED,
      link: 'sub',
      moved: PAGE,
      free: true,
    });
  });

  test('a page is not moved onto a link, and the link and its target are left as they are', async () => {
    const sandbox = await makeFolderHostSandbox({ 'page.md': PAGE }, 'ok-linked-page-');
    onTestFinished(() => sandbox.close());
    const target = join(sandbox.root, 'outside.md');
    writeFileSync(target, 'Outside text.\n');
    symlinkSync(target, join(sandbox.folder, 'taken.md'));
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();

    const answer = await move(host, 'page.md', 'taken.md');

    expect({
      refused: answer.status >= 400 && answer.status < 500,
      link: readlinkSync(join(sandbox.folder, 'taken.md')),
      target: readFileSync(target, 'utf8'),
      page: regularFileText(join(sandbox.folder, 'page.md')),
    }).toEqual({ refused: true, link: target, target: 'Outside text.\n', page: PAGE });
  });

  test('a folder that became a link outside the folder is not moved, and the link is left as it is', async () => {
    const sandbox = await makeFolderHostSandbox(
      { 'kept/page.md': PAGE, 'linked/inner.md': PAGE },
      'ok-linked-page-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    const id = await fileIdAt(host, 'folder', 'linked');
    await host.localBrain.files.close();
    const elsewhere = join(sandbox.root, 'elsewhere');
    renameSync(join(sandbox.folder, 'linked'), elsewhere);
    symlinkSync(elsewhere, join(sandbox.folder, 'linked'));

    const answer = await call(host, 'POST', `folders/${encodeURIComponent(id)}/move`, {
      path: 'renamed-folder',
    });

    expect({
      refused: refusalOf(answer),
      link: readlinkSync(join(sandbox.folder, 'linked')),
      inside: readFileSync(join(elsewhere, 'inner.md'), 'utf8'),
      renamed:
        lstatSync(join(sandbox.folder, 'renamed-folder'), { throwIfNoEntry: false }) !== undefined,
    }).toEqual({ refused: SOURCE_REFUSED, link: elsewhere, inside: PAGE, renamed: false });
  });
});

describe('a move onto a path where one of its folders is a file', () => {
  test('a page moved under a file where a folder of its new path should be is refused, naming the file, and nothing moves', async () => {
    const sandbox = await makeFolderHostSandbox(
      { 'page.md': PAGE, sub: 'A plain file.\n' },
      'ok-linked-page-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();

    const answers = [];
    for (const toPath of ['sub/page.md', 'sub/deeper/page.md']) {
      const { status, body } = await move(host, 'page.md', toPath);
      answers.push({ status, message: body.message, code: body.code });
    }
    await host.localBrain.files.reconcile();

    const refused = {
      status: 409,
      message: 'A file named sub already exists.',
      code: 'NAME_COLLISION',
    };
    expect({
      answers,
      page: regularFileText(join(sandbox.folder, 'page.md')),
      sub: regularFileText(join(sandbox.folder, 'sub')),
      pages: (await openState(host)).pages,
    }).toEqual({
      answers: [refused, refused],
      page: PAGE,
      sub: 'A plain file.\n',
      pages: ['page'],
    });
  });
});

describe('a link reached through a folder link, named by path to the rename and delete routes', () => {
  const pathAction = (host: LocalFolderHost, route: string, body: unknown) =>
    fetch(`${host.url}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify(body),
    });

  async function linkInsideLinkedFolder() {
    const sandbox = await makeFolderHostSandbox({ 'other/kept.md': PAGE }, 'ok-linked-page-');
    onTestFinished(() => sandbox.close());
    mkdirSync(join(sandbox.folder, 'real'));
    symlinkSync('../other', join(sandbox.folder, 'real', 'M'));
    symlinkSync('real', join(sandbox.folder, 'L'));
    const host = await sandbox.start();
    await host.opening;
    await host.localBrain.files.reconcile();
    await fileIdAt(host, 'symlink', 'L');
    await fileIdAt(host, 'symlink', 'real/M');
    return { host, folder: sandbox.folder };
  }

  test('renaming L/M is refused as renaming the link real/M is, and the folder the link points to stays where it is', async () => {
    const { host, folder } = await linkInsideLinkedFolder();

    const throughLink = await pathAction(host, '/api/rename-path', {
      kind: 'folder',
      fromPath: 'L/M',
      toPath: 'L/M2',
    });
    const direct = await pathAction(host, '/api/rename-path', {
      kind: 'folder',
      fromPath: 'real/M',
      toPath: 'real/M2',
    });
    await host.localBrain.files.reconcile();

    expect({
      throughLink: throughLink.status,
      direct: direct.status,
      link: readlinkSync(join(folder, 'real', 'M')),
      kept: regularFileText(join(folder, 'other', 'kept.md')),
      renamed: lstatSync(join(folder, 'real', 'M2'), { throwIfNoEntry: false }) !== undefined,
    }).toEqual({ throughLink: 404, direct: 404, link: '../other', kept: PAGE, renamed: false });
  });

  test('deleting L/M deletes the link real/M, and the folder the link points to keeps its page', async () => {
    const { host, folder } = await linkInsideLinkedFolder();

    const answer = await pathAction(host, '/api/delete-path', { kind: 'folder', path: 'L/M' });

    expect({
      status: answer.status,
      deleted: ((await answer.json()) as { deletedDocNames?: unknown }).deletedDocNames,
    }).toEqual({ status: 200, deleted: [] });
    await vi.waitFor(
      () => expect(lstatSync(join(folder, 'real', 'M'), { throwIfNoEntry: false })).toBeUndefined(),
      { timeout: 10_000 },
    );
    await host.localBrain.files.reconcile();
    expect({
      kept: regularFileText(join(folder, 'other', 'kept.md')),
      outerLink: readlinkSync(join(folder, 'L')),
    }).toEqual({ kept: PAGE, outerLink: 'real' });
  });
});
