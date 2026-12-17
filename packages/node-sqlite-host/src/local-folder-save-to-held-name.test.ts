import { link, lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { expect, onTestFinished, test } from 'vitest';
import { canMakeLinks } from '../../../test-support/capabilities.test-helper.ts';
import {
  documentContent,
  type FolderHostSandbox,
  filesIn,
  listing,
  makeFolderHostSandbox,
  movePage,
  onDisk,
  openState,
  settledOrRefusal,
  unsettledObligations,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const KEPT =
  'The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which file it is. Do not repeat this write.';
const LINK_AT_NEW_PATH =
  "is a symbolic link; removing it, or replacing it with a file that holds exactly the page's text, releases the page";
const LINKS_AT_NEW_PATH =
  "symbolic links at a page's new path, held until each is removed or replaced by a file that holds exactly the page's text";
const OUTSIDE = '# Outside\n';
const INNER = '# Inner\n';

async function write(host: LocalFolderHost, documentPath: string, content: string) {
  const { status, body } = await writeAt(host, `${documentPath}.md`, { content, mode: 'replace' });
  return {
    status,
    outcome: body?.outcome,
    saved: body?.saved,
    nextStep: body?.nextStep,
    detail: body?.detail,
  };
}

async function openHost(files: Record<string, string>) {
  const held = new Set<string>();
  const sandbox = await makeFolderHostSandbox(files, 'ok-save-to-held-name-');
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  return { sandbox, host, held, folder: sandbox.folder };
}

async function outsideFile(sandbox: FolderHostSandbox): Promise<string> {
  const outside = join(sandbox.root, 'outside.md');
  await writeFile(outside, OUTSIDE);
  return outside;
}

async function expectHeldWhileOtherPagesSync(
  host: LocalFolderHost,
  folder: string,
  other: string,
  held: {
    readonly relPath: string;
    readonly hazard: string;
    readonly kind: string;
    readonly atNewPath?: true;
  },
  recordPass?: (pass: unknown) => void,
) {
  const pass = await host.localBrain.files.reconcile();
  recordPass?.(pass);
  expect(pass.heldNames).toContainEqual(held);
  await writeFile(join(folder, `${other}.md`), '# Changed outside\n');
  await host.localBrain.files.reconcile();
  expect(await documentContent(host, other)).toBe('# Changed outside\n');
}

async function expectLanded(host: LocalFolderHost, folder: string, relPath: string, text: string) {
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  expect({
    file: await onDisk(join(folder, relPath)),
    settled: await settledOrRefusal(host),
    unsettled: await unsettledObligations(host),
    open: await openState(host),
  }).toEqual({
    file: text,
    settled: 'ran',
    unsettled: [],
    open: { conflicts: [], publicationsInFlight: 0 },
  });
}

test("a folder that replaces a page's file before its save lands holds that page while the pass goes on, and the page lands once the folder is removed", async (ctx) => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n', 'b.md': '# B\n' });
  const identity = async (relPath: string) => {
    const stat = await lstat(join(folder, relPath), { bigint: true });
    return {
      relPath,
      dev: String(stat.dev),
      ino: String(stat.ino),
      birthNs: String(stat.birthtimeNs),
      ctimeNs: String(stat.ctimeNs),
      directory: stat.isDirectory(),
    };
  };
  const observe = async (phase: string) => {
    const [originalPath, childPath, mappings, publications] = await Promise.allSettled([
      identity('a.md'),
      identity('a.md/inner.md'),
      host.localBrain.project.db.query(
        'SELECT workspace_id, doc_id, rel_path, file_identity, file_birth FROM doc_mapping',
        [],
      ),
      host.localBrain.project.db.query(
        "SELECT doc_id, CAST(payload AS TEXT) AS payload FROM pending_op WHERE op_id = 'ok:publication:v1'",
        [],
      ),
    ]);
    return { phase, originalPath, childPath, mappings, publications };
  };
  let beforeRemoval: unknown = { phase: 'before-removal', status: 'not-reached' };
  let passAtHold: unknown = { phase: 'held-name-reconcile-returned', status: 'not-reached' };
  onTestFinished(async () => {
    if (ctx.task.result?.state !== 'fail') return;
    console.error(
      inspect(
        {
          event: 'held-name-reconcile-failure',
          originalDocument: 'a',
          childDocument: 'a.md/inner',
          beforeRemoval,
          passAtHold,
          afterFailure: await observe('after-failure-before-teardown'),
        },
        { depth: null, maxArrayLength: null, maxStringLength: null },
      ),
    );
  });
  held.add('a.md');
  await write(host, 'a', '# A edited\n');
  beforeRemoval = await observe('before-removal');
  await rm(join(folder, 'a.md'));
  await mkdir(join(folder, 'a.md'));
  await writeFile(join(folder, 'a.md', 'inner.md'), INNER);
  held.clear();

  await expectHeldWhileOtherPagesSync(
    host,
    folder,
    'b',
    { relPath: 'a.md', hazard: 'file-type', kind: 'document' },
    (pass) => {
      passAtHold = {
        phase: 'held-name-reconcile-returned',
        value: inspect(pass, { depth: null, maxArrayLength: null, maxStringLength: null }),
      };
    },
  );
  expect(await settledOrRefusal(host)).toBe(
    "Local files have unresolved changes (files in a folder at a page's file path, held until the folder or the page is renamed: a.md/inner.md (in the folder a.md); paths that are not the file or folder a page needs, held until each is renamed or removed: a.md (not a file))",
  );
  expect(await write(host, 'a', '# A again\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `a.md is not a file; renaming or removing what is there releases the page. ${KEPT}`,
  });
  expect({
    folder: listing(join(folder, 'a.md')),
    inner: await onDisk(join(folder, 'a.md', 'inner.md')),
  }).toEqual({
    folder: ['inner.md'],
    inner: INNER,
  });

  await rm(join(folder, 'a.md'), { recursive: true });
  await expectLanded(host, folder, 'a.md', '# A again\n');
});

test("a symbolic link made at a new page's name before its first save lands holds that page while the pass goes on, and the page lands once the link is removed", async (ctx) => {
  ctx.skip(!canMakeLinks(), 'this user cannot make symbolic links on this computer (EPERM)');
  const { sandbox, host, held, folder } = await openHost({ 'a.md': '# A\n' });
  held.add('new.md');
  await write(host, 'new', '# New\n');
  const outside = await outsideFile(sandbox);
  await symlink(outside, join(folder, 'new.md'));
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'a', {
    relPath: 'new.md',
    hazard: 'symlink',
    kind: 'document',
    atNewPath: true,
  });
  expect(await settledOrRefusal(host)).toBe(
    `Local files have unresolved changes (${LINKS_AT_NEW_PATH}: new.md)`,
  );
  expect(await write(host, 'new', '# New again\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `new.md ${LINK_AT_NEW_PATH}. ${KEPT}`,
  });
  expect(await onDisk(outside)).toBe(OUTSIDE);

  await rm(join(folder, 'new.md'));
  await expectLanded(host, folder, 'new.md', '# New again\n');
  expect(await onDisk(outside)).toBe(OUTSIDE);
});

test("a symbolic link made at a moved page's new name before the move lands holds that page while the pass goes on, and the page lands there once the link is removed", async (ctx) => {
  ctx.skip(!canMakeLinks(), 'this user cannot make symbolic links on this computer (EPERM)');
  const { sandbox, host, held, folder } = await openHost({ 'a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  const outside = await outsideFile(sandbox);
  await symlink(outside, join(folder, 'b.md'));
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'c', {
    relPath: 'b.md',
    hazard: 'symlink',
    kind: 'document',
    atNewPath: true,
  });
  expect(await settledOrRefusal(host)).toBe(
    `Local files have unresolved changes (${LINKS_AT_NEW_PATH}: b.md)`,
  );
  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `b.md ${LINK_AT_NEW_PATH}. ${KEPT}`,
  });
  expect(await onDisk(outside)).toBe(OUTSIDE);

  await rm(join(folder, 'b.md'));
  await expectLanded(host, folder, 'b.md', '# B text\n');
  expect({ files: filesIn(folder), outside: await onDisk(outside) }).toEqual({
    files: ['b.md', 'c.md'],
    outside: OUTSIDE,
  });
});

test('a folder at the requested path blocks a new page and keeps its contents', async () => {
  const { host, folder } = await openHost({ 'new.md/inner.md': INNER });
  expect(await write(host, 'new', '# New\n')).toMatchObject({ status: 409 });
  expect(await onDisk(join(folder, 'new.md', 'inner.md'))).toBe(INNER);
});

test("a folder made at a new page's name before its first save holds the page until the folder is removed", async () => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n' });
  held.add('new.md');
  await write(host, 'new', '# Draft\n');
  await mkdir(join(folder, 'new.md'));
  await writeFile(join(folder, 'new.md', 'inner.md'), INNER);
  held.clear();
  await host.localBrain.files.reconcile();

  expect(await write(host, 'new', '# New\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `new.md is not a file; renaming or removing what is there releases the page. ${KEPT}`,
  });
  await expectHeldWhileOtherPagesSync(host, folder, 'a', {
    relPath: 'new.md',
    hazard: 'file-type',
    kind: 'document',
  });
  expect(await settledOrRefusal(host)).toBe(
    'Local files have unresolved changes (paths that are not the file or folder a page needs, held until each is renamed or removed: new.md (not a file))',
  );
  expect(await onDisk(join(folder, 'new.md', 'inner.md'))).toBe(INNER);

  await rm(join(folder, 'new.md'), { recursive: true });
  await expectLanded(host, folder, 'new.md', '# New\n');
});

test("a folder of pages made at a moved page's new name before the move lands holds that page as not a file, and the page lands there once the folder is removed", async () => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  await mkdir(join(folder, 'b.md'));
  await writeFile(join(folder, 'b.md', 'inner.md'), INNER);
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'c', {
    relPath: 'b.md',
    hazard: 'file-type',
    kind: 'document',
  });
  expect(await settledOrRefusal(host)).toBe(
    'Local files have unresolved changes (paths that are not the file or folder a page needs, held until each is renamed or removed: b.md (not a file))',
  );
  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `b.md is not a file; renaming or removing what is there releases the page. ${KEPT}`,
  });
  expect(await onDisk(join(folder, 'b.md', 'inner.md'))).toBe(INNER);

  await rm(join(folder, 'b.md'), { recursive: true });
  await expectLanded(host, folder, 'b.md', '# B text\n');
  expect(filesIn(folder)).toEqual(['b.md', 'c.md']);
});

test('an agent write to a moved page whose move has not reached disk, with nothing at its new name, still answers that the save waits to reach disk, and the page lands there on the next pass', async () => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  await host.localBrain.files.reconcile();

  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'projection_held',
    saved: false,
    nextStep: 're_read',
    detail: null,
  });

  held.clear();
  await expectLanded(host, folder, 'b.md', '# B text\n');
  expect(filesIn(folder)).toEqual(['b.md']);
});

test("a file with a second hard link made at a new page's name before its first save lands holds that page, the write and the settle name renaming or removing that file, and the page lands once it is removed", async () => {
  const { sandbox, host, held, folder } = await openHost({ 'a.md': '# A\n' });
  held.add('new.md');
  await write(host, 'new', '# New\n');
  const outside = await outsideFile(sandbox);
  await link(outside, join(folder, 'new.md'));
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'a', {
    relPath: 'new.md',
    hazard: 'hard-link',
    kind: 'document',
    atNewPath: true,
  });
  expect(await settledOrRefusal(host)).toBe(
    "Local files have unresolved changes (files with more than one hard link at a page's new path, held until each is renamed or removed: new.md)",
  );
  expect(await write(host, 'new', '# New again\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `new.md has more than one hard link; renaming or removing that file releases the page. ${KEPT}`,
  });

  await rm(outside);
  await host.localBrain.files.reconcile();
  expect(await write(host, 'new', '# New once more\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `new.md is a file OpenKnowledge did not write, at the path of a new page it has not written yet, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page. ${KEPT}`,
  });

  await rm(join(folder, 'new.md'));
  await expectLanded(host, folder, 'new.md', '# New once more\n');
});

test("a folder made at a moved page's old name before the move lands holds that page there, its write names that folder, and the page lands at its new name once the folder is removed", async () => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  await rm(join(folder, 'a.md'));
  await mkdir(join(folder, 'a.md'));
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'c', {
    relPath: 'a.md',
    hazard: 'file-type',
    kind: 'document',
  });
  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `a.md is not a file; renaming or removing what is there releases the page. ${KEPT}`,
  });

  await rm(join(folder, 'a.md'), { recursive: true });
  await expectLanded(host, folder, 'b.md', '# B text\n');
  expect(filesIn(folder)).toEqual(['b.md', 'c.md']);
});

test("a symbolic link made at a moved page's old name before the move lands leaves the move free: its write answers that the save waits to reach disk, and the page lands at its new name with the link left as it is", async (ctx) => {
  ctx.skip(!canMakeLinks(), 'this user cannot make symbolic links on this computer (EPERM)');
  const { sandbox, host, held, folder } = await openHost({ 'a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  const outside = await outsideFile(sandbox);
  await rm(join(folder, 'a.md'));
  await symlink(outside, join(folder, 'a.md'));
  await host.localBrain.files.reconcile();

  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'projection_held',
    saved: false,
    nextStep: 're_read',
    detail: null,
  });

  held.clear();
  await host.localBrain.files.reconcile();
  expect({
    file: await onDisk(join(folder, 'b.md')),
    unsettled: await unsettledObligations(host),
    open: await openState(host),
    link: (await lstat(join(folder, 'a.md'))).isSymbolicLink(),
    outside: await onDisk(outside),
  }).toEqual({
    file: '# B text\n',
    unsettled: [],
    open: { conflicts: [], publicationsInFlight: 0 },
    link: true,
    outside: OUTSIDE,
  });
});

test("a file made where a moved page's old folder was, before the move lands, leaves the move free: its write lands the page at its new name and leaves the file as it is", async () => {
  const { host, held, folder } = await openHost({ 'sub/a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'sub/a.md', 'b.md')).toBe(200);
  await rm(join(folder, 'sub'), { recursive: true });
  await writeFile(join(folder, 'sub'), OUTSIDE);
  await host.localBrain.files.reconcile();
  held.clear();

  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'applied',
    saved: true,
    nextStep: 'none',
    detail: null,
  });

  await host.localBrain.files.reconcile();
  expect({
    file: await onDisk(join(folder, 'b.md')),
    unsettled: await unsettledObligations(host),
    open: await openState(host),
    sub: await onDisk(join(folder, 'sub')),
  }).toEqual({
    file: '# B text\n',
    unsettled: [],
    open: { conflicts: [], publicationsInFlight: 0 },
    sub: OUTSIDE,
  });
});

test('a moved page held at both its old and new names answers with the new name, the one the settle names, and lands once both are cleared', async () => {
  const { host, held, folder } = await openHost({ 'a.md': '# A\n', 'c.md': '# C\n' });
  held.add('b.md');
  expect(await movePage(host, 'a.md', 'b.md')).toBe(200);
  await rm(join(folder, 'a.md'));
  await mkdir(join(folder, 'a.md'));
  await mkdir(join(folder, 'b.md'));
  held.clear();

  await expectHeldWhileOtherPagesSync(host, folder, 'c', {
    relPath: 'b.md',
    hazard: 'file-type',
    kind: 'document',
  });
  expect(await settledOrRefusal(host)).toBe(
    'Local files have unresolved changes (paths that are not the file or folder a page needs, held until each is renamed or removed: b.md (not a file))',
  );
  expect(await write(host, 'b', '# B text\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `b.md is not a file; renaming or removing what is there releases the page. ${KEPT}`,
  });

  await rm(join(folder, 'a.md'), { recursive: true });
  await rm(join(folder, 'b.md'), { recursive: true });
  await expectLanded(host, folder, 'b.md', '# B text\n');
  expect(filesIn(folder)).toEqual(['b.md', 'c.md']);
});

test("a symbolic link made where a new page's folder was projected, before the page's first save lands, is named as the folder to put back, since other pages may live in it", async (ctx) => {
  ctx.skip(!canMakeLinks(), 'this user cannot make symbolic links on this computer (EPERM)');
  const { sandbox, host, held, folder } = await openHost({ 'a.md': '# A\n' });
  held.add('sub/new.md');
  await write(host, 'sub/new', '# New\n');
  expect(listing(join(folder, 'sub'))).toEqual([]);
  const elsewhere = join(sandbox.root, 'elsewhere');
  await mkdir(elsewhere);
  await rm(join(folder, 'sub'), { recursive: true });
  await symlink(elsewhere, join(folder, 'sub'));
  held.clear();

  const pass = await host.localBrain.files.reconcile();
  expect(pass.projection.heldFolders?.map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'sub', reason: 'folder-replaced' },
  ]);
  await writeFile(join(folder, 'a.md'), '# Changed outside\n');
  await host.localBrain.files.reconcile();
  expect(await documentContent(host, 'a')).toBe('# Changed outside\n');
  expect(await settledOrRefusal(host)).toBe(
    'Local files have unresolved changes (replaced folders: sub)',
  );
  expect(await write(host, 'sub/new', '# New again\n')).toEqual({
    status: 200,
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: `sub is a symbolic link; replacing it with the folder itself releases the page. ${KEPT.replace('which file', 'which folder')}`,
  });
  expect(listing(elsewhere)).toEqual([]);

  await rm(join(folder, 'sub'));
  await mkdir(join(folder, 'sub'));
  await expectLanded(host, folder, 'sub/new.md', '# New again\n');
  expect(listing(elsewhere)).toEqual([]);
});
