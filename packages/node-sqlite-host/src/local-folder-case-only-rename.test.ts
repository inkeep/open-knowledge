import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { getLogger } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  documentHistory,
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
  newestVersion,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const busy = vi.hoisted(() => new Set<string>());
const refusedDestinations = vi.hoisted(() => new Map<string, string>());
const sameFileRenames = vi.hoisted(() => ({
  keepSpelling: false,
  afterRename: undefined as ((from: string, to: string) => void) | undefined,
}));

function sameFile(from: string, to: string): boolean {
  const source = lstatSync(from, { bigint: true, throwIfNoEntry: false });
  const target = lstatSync(to, { bigint: true, throwIfNoEntry: false });
  return source !== undefined && source.dev === target?.dev && source.ino === target.ino;
}

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      if (sameFileRenames.keepSpelling && sameFile(from, to)) return;
      const refused = refusedDestinations.get(to);
      if (refused !== undefined)
        throw Object.assign(new Error(`${refused}: refused, rename '${from}' -> '${to}'`), {
          code: refused,
          syscall: 'rename',
          path: from,
          dest: to,
        });
      if (busy.has(from))
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, rename '${from}' -> '${to}'`),
          {
            code: 'EBUSY',
            syscall: 'rename',
            path: from,
            dest: to,
          },
        );
      await server.tracedRename(from, to, publish);
      sameFileRenames.afterRename?.(from, to);
    },
  };
});

const SAVED = '# Old\n\nSaved.\n';
const WRITTEN_ELSEWHERE = '# Old\n\nWritten by another program.\n';
const EDITED = '# Old\n\nEdited in the app.\n';

function probeCaseInsensitiveTmp(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'ok-case-only-rename-probe-'));
  try {
    writeFileSync(join(dir, 'Probe.md'), 'x');
    return existsSync(join(dir, 'probe.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

async function move(
  host: LocalFolderHost,
  kind: 'file' | 'folder',
  fromPath: string,
  toPath: string,
) {
  const moved = await fileActions(host).move({ kind, fromPath, toPath });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
}

async function replaceExisting(host: LocalFolderHost, path: string, content: string) {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    { content, mode: 'replace' },
    { create: false },
  );
  expect(response.ok, await response.clone().text()).toBe(true);
  return response;
}

async function pagesOnDisk(sandbox: FolderHostSandbox): Promise<Record<string, string>> {
  const names = (await readdir(sandbox.folder)).filter((name) => name.endsWith('.md')).sort();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await readFile(join(sandbox.folder, name), 'utf8')]),
    ),
  );
}

async function livePages(host: LocalFolderHost): Promise<{ name: string; doc_id: string }[]> {
  return (
    await host.localBrain.project.db.query<{ name: string; doc_id: string }>(
      "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name, doc_id FROM docs WHERE deleted_at IS NULL ORDER BY name",
      [],
    )
  ).rows;
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  return (
    await host.localBrain.project.db.query<{ reason: string }>(
      'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
      [],
    )
  ).rows.map(({ reason }) => reason);
}

async function savedPage(options: { holdNewSpelling?: boolean } = {}) {
  const sandbox = await makeFolderHostSandbox({ 'old.md': SAVED }, 'ok-case-only-rename-');
  onTestFinished(() => sandbox.close());
  const held = new Set(options.holdNewSpelling === true ? ['Old.md'] : []);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('old.md'));
  if (page === undefined) throw new Error('old.md was not taken in');
  const version = await newestVersion(host, 'old.md');
  const renameToNewSpelling = () => move(host, 'file', 'old.md', 'Old.md');
  const passes = async (count: number) => {
    for (let pass = 0; pass < count; pass += 1) await host.localBrain.files.reconcile();
  };
  return { sandbox, host, page, version, renameToNewSpelling, passes, release: () => held.clear() };
}

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only on a case-insensitive disk takes the new spelling on disk and keeps it through later edits and passes',
  async () => {
    const { sandbox, host, page, version, renameToNewSpelling, passes } = await savedPage();

    await renameToNewSpelling();
    await passes(1);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);

    await replaceExisting(host, 'Old.md', EDITED);
    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': EDITED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
    const history = await documentHistory(host, 'Old.md');
    expect(history.status).toBe(200);
    expect(history.versions.map(({ version }) => version)).toContain(version);
  },
);

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only and then edited before the rename reached a case-insensitive disk lands under the new spelling with the edit',
  async () => {
    const { sandbox, host, page, renameToNewSpelling, passes, release } = await savedPage({
      holdNewSpelling: true,
    });
    await renameToNewSpelling();
    await passes(1);
    expect(await pagesOnDisk(sandbox)).toEqual({ 'old.md': SAVED });
    await replaceExisting(host, 'Old.md', EDITED);

    release();
    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': EDITED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
  },
);

test.runIf(CASE_INSENSITIVE_TMP)(
  'a case-only rename stopped after its file took the new spelling on a case-insensitive disk finishes on the next pass',
  async () => {
    const { sandbox, host, page, renameToNewSpelling, passes, release } = await savedPage({
      holdNewSpelling: true,
    });
    await renameToNewSpelling();
    await passes(1);
    await rename(join(sandbox.folder, 'old.md'), join(sandbox.folder, 'Old.md'));

    release();
    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
  },
);

async function filesLeftAside(sandbox: FolderHostSandbox): Promise<string[]> {
  return (await readdir(sandbox.folder)).filter((name) => ATOMIC_TEMP_PATH_RE.test(name));
}

function renamesKeepSpellingOfSameFile(): void {
  sameFileRenames.keepSpelling = true;
  onTestFinished(() => {
    sameFileRenames.keepSpelling = false;
    sameFileRenames.afterRename = undefined;
    refusedDestinations.clear();
  });
}

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only on a disk whose rename onto the same file keeps the old spelling, as Linux FAT32 and exFAT drives do, takes the new spelling and keeps it through later passes',
  async () => {
    renamesKeepSpellingOfSameFile();
    const { sandbox, host, page, version, renameToNewSpelling, passes } = await savedPage();

    await renameToNewSpelling();
    await passes(1);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);

    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await filesLeftAside(sandbox)).toEqual([]);
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
    const history = await documentHistory(host, 'Old.md');
    expect(history.status).toBe(200);
    expect(history.versions.map(({ version }) => version)).toContain(version);
  },
);

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only on a disk that keeps the old spelling, whose file cannot take the new name, stays under its old name, reports the failure, and takes the new spelling once it can',
  async () => {
    renamesKeepSpellingOfSameFile();
    const { sandbox, host, page, renameToNewSpelling, passes } = await savedPage();
    refusedDestinations.set(join(sandbox.folder, 'Old.md'), 'EBUSY');

    await renameToNewSpelling();
    const held = await host.localBrain.files.reconcile();

    expect(held.projection.failedPublications).toEqual([
      expect.objectContaining({ docId: page, relPath: 'Old.md', code: 'EBUSY' }),
    ]);
    expect(await pagesOnDisk(sandbox)).toEqual({ 'old.md': SAVED });
    expect(await filesLeftAside(sandbox)).toEqual([]);

    refusedDestinations.clear();
    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await filesLeftAside(sandbox)).toEqual([]);
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
  },
);

interface MovedAside {
  readonly relPath: string;
  readonly movedAside: string;
  readonly err?: { readonly code?: string };
}

function projectorWarnings() {
  const warn = vi.spyOn(getLogger('local-projector'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const fields = () =>
    warn.mock.calls.flatMap(([entry]) =>
      typeof entry === 'object' && entry !== null ? [entry as Record<string, unknown>] : [],
    );
  return {
    movedAside: () =>
      fields().filter(
        (entry): entry is Record<string, unknown> & MovedAside => 'movedAside' in entry,
      ),
    failureCodes: (docId: string) =>
      fields()
        .filter((entry) => entry.docId === docId && 'code' in entry)
        .map((entry) => entry.code),
  };
}

test.runIf(CASE_INSENSITIVE_TMP)(
  "a page renamed by letter case only on a disk that keeps the old spelling leaves another program's file written at the name while the page's file is moved aside, and keeps the page's text aside",
  async () => {
    renamesKeepSpellingOfSameFile();
    const warnings = projectorWarnings();
    const { sandbox, host, renameToNewSpelling } = await savedPage();
    sameFileRenames.afterRename = (from, to) => {
      if (from !== join(sandbox.folder, 'old.md') || !ATOMIC_TEMP_PATH_RE.test(to)) return;
      sameFileRenames.afterRename = undefined;
      writeFileSync(join(sandbox.folder, 'Old.md'), WRITTEN_ELSEWHERE, { flag: 'wx' });
    };

    await renameToNewSpelling();
    await host.localBrain.files.reconcile();

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': WRITTEN_ELSEWHERE });
    const [kept, ...more] = warnings.movedAside();
    expect(more).toEqual([]);
    expect(kept).toMatchObject({
      relPath: 'old.md',
      movedAside: expect.stringMatching(ATOMIC_TEMP_PATH_RE),
    });
    expect(await readFile(join(sandbox.folder, kept?.movedAside ?? ''), 'utf8')).toBe(SAVED);
  },
);

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only on a disk that keeps the old spelling, whose file can take neither name back, reports the first failure and logs where its file stays',
  async () => {
    renamesKeepSpellingOfSameFile();
    const warnings = projectorWarnings();
    const { sandbox, host, page, renameToNewSpelling } = await savedPage();
    refusedDestinations.set(join(sandbox.folder, 'Old.md'), 'EBUSY');
    refusedDestinations.set(join(sandbox.folder, 'old.md'), 'EIO');

    await renameToNewSpelling();
    await host.localBrain.files.reconcile();

    expect(warnings.failureCodes(page).at(0)).toBe('EBUSY');
    const [kept, ...more] = warnings.movedAside();
    expect(more).toEqual([]);
    expect(kept).toMatchObject({
      relPath: 'old.md',
      movedAside: expect.stringMatching(ATOMIC_TEMP_PATH_RE),
      err: expect.objectContaining({ code: 'EIO' }),
    });
    expect(await readFile(join(sandbox.folder, kept?.movedAside ?? ''), 'utf8')).toBe(SAVED);
  },
);

test.runIf(!CASE_INSENSITIVE_TMP)(
  'a page renamed by letter case only on a case-sensitive disk moves to a file with the new spelling and keeps its document and history',
  async () => {
    const { sandbox, host, page, version, renameToNewSpelling, passes } = await savedPage();

    await renameToNewSpelling();
    await passes(2);

    expect(await pagesOnDisk(sandbox)).toEqual({ 'Old.md': SAVED });
    expect(await livePages(host)).toEqual([{ name: 'Old', doc_id: page }]);
    expect(await openConflicts(host)).toEqual([]);
    const history = await documentHistory(host, 'Old.md');
    expect(history.status).toBe(200);
    expect(history.versions.map(({ version }) => version)).toContain(version);
  },
);

const PAGE = '# Page\n\nIn the folder.\n';
const DEEP = '# Deep\n\nIn a child folder.\n';
const OTHER = '# Other\n\nOutside the folder.\n';

async function folderTree(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(root.length + 1)
        .split(sep)
        .join('/'),
    )
    .sort();
  return Object.fromEntries(
    await Promise.all(files.map(async (file) => [file, await readFile(join(root, file), 'utf8')])),
  );
}

async function savedFolder() {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/page.md': PAGE, 'sub/child/deep.md': DEEP, 'other.md': OTHER },
    'ok-case-only-folder-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/page.md'));
  const deep = host.localBrain.storage.docRegistry.idForPath(
    storedDocumentPath('sub/child/deep.md'),
  );
  if (page === undefined || deep === undefined) throw new Error('sub was not taken in');
  const version = await newestVersion(host, 'sub/page.md');
  const renameToNewSpelling = () => move(host, 'folder', 'sub', 'Sub');
  const passes = async (count: number) => {
    for (let pass = 0; pass < count; pass += 1) await host.localBrain.files.reconcile();
  };
  const write = async (documentPath: string, content: string) =>
    (await (await replaceExisting(host, `${documentPath}.md`, content)).json()) as {
      outcome?: string;
      saved?: boolean;
      detail?: string;
    };
  return {
    sandbox,
    host,
    page,
    deep,
    version,
    renameToNewSpelling,
    passes,
    write,
  };
}

async function expectSettledFolder(host: LocalFolderHost): Promise<void> {
  const pass = await host.localBrain.files.reconcile();
  expect(pass.projection.heldFolders).toBeUndefined();
  expect(pass.projection.failedPublications).toBeUndefined();
  expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
  expect(await openConflicts(host)).toEqual([]);
}

test.runIf(CASE_INSENSITIVE_TMP)(
  'a folder renamed by letter case only on a case-insensitive disk takes the new spelling on disk, and its pages keep their documents and take later edits',
  async () => {
    const { sandbox, host, page, deep, version, renameToNewSpelling, passes, write } =
      await savedFolder();

    await renameToNewSpelling();
    await passes(1);

    expect(await readdir(sandbox.folder)).toContain('Sub');
    expect(await readdir(sandbox.folder)).not.toContain('sub');
    expect(await folderTree(sandbox.folder)).toEqual({
      'Sub/child/deep.md': DEEP,
      'Sub/page.md': PAGE,
      'other.md': OTHER,
    });
    expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('Sub/page.md'))).toBe(
      page,
    );
    expect(
      host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('Sub/child/deep.md')),
    ).toBe(deep);

    expect(await write('Sub/page', EDITED)).toMatchObject({ outcome: 'applied', saved: true });
    expect(await write('other', EDITED)).toMatchObject({ outcome: 'applied', saved: true });
    await passes(2);

    expect(await folderTree(sandbox.folder)).toEqual({
      'Sub/child/deep.md': DEEP,
      'Sub/page.md': EDITED,
      'other.md': EDITED,
    });
    await expectSettledFolder(host);
    const history = await documentHistory(host, 'Sub/page.md');
    expect(history.status).toBe(200);
    expect(history.versions.map(({ version }) => version)).toContain(version);
  },
);

test.runIf(CASE_INSENSITIVE_TMP)(
  'a folder renamed by letter case only while its directory is busy is held with the error, then takes the new spelling, and nothing of the failure is left',
  async () => {
    const { sandbox, host, page, renameToNewSpelling, passes, write } = await savedFolder();
    onTestFinished(() => busy.clear());
    const warn = vi.spyOn(getLogger('local-projector'), 'warn');
    onTestFinished(() => warn.mockRestore());
    const folderBusy = expect.objectContaining({ folderId: expect.any(String), code: 'EBUSY' });
    const busyWarnings = () =>
      warn.mock.calls.filter(([fields]) => folderBusy.asymmetricMatch(fields)).length;
    busy.add(join(sandbox.folder, 'sub'));

    await renameToNewSpelling();
    const held = await host.localBrain.files.reconcile();
    expect(held.projection.heldFolders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relPath: 'Sub',
          reason: 'publication-failed',
          failure: expect.objectContaining({ code: 'EBUSY' }),
        }),
      ]),
    );
    expect(await readdir(sandbox.folder)).toContain('sub');
    const answer = await write('Sub/page', EDITED);
    expect(answer).toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
    expect(answer.detail).toEqual(expect.stringMatching(/folder Sub.*EBUSY/));
    expect(busyWarnings()).toBe(1);

    busy.clear();
    await passes(2);

    expect(await readdir(sandbox.folder)).toContain('Sub');
    expect(await readdir(sandbox.folder)).not.toContain('sub');
    expect(await folderTree(sandbox.folder)).toEqual({
      'Sub/child/deep.md': DEEP,
      'Sub/page.md': EDITED,
      'other.md': OTHER,
    });
    expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('Sub/page.md'))).toBe(
      page,
    );
    await expectSettledFolder(host);
    expect(busyWarnings()).toBe(1);

    busy.add(join(sandbox.folder, 'Sub'));
    await move(host, 'folder', 'Sub', 'SUB');
    await passes(1);
    expect(busyWarnings()).toBe(2);
    busy.clear();
    await passes(2);
    expect(await readdir(sandbox.folder)).toContain('SUB');
    expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('SUB/page.md'))).toBe(
      page,
    );
  },
);

test.runIf(!CASE_INSENSITIVE_TMP)(
  'a folder renamed by letter case only on a case-sensitive disk moves to a folder with the new spelling and its pages keep their documents',
  async () => {
    const { sandbox, host, page, deep, renameToNewSpelling, passes, write } = await savedFolder();

    await renameToNewSpelling();
    await passes(2);

    expect(await folderTree(sandbox.folder)).toEqual({
      'Sub/child/deep.md': DEEP,
      'Sub/page.md': PAGE,
      'other.md': OTHER,
    });
    expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('Sub/page.md'))).toBe(
      page,
    );
    expect(
      host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('Sub/child/deep.md')),
    ).toBe(deep);
    expect(await write('Sub/page', EDITED)).toMatchObject({ outcome: 'applied', saved: true });
    await passes(1);
    expect(await folderTree(sandbox.folder)).toMatchObject({ 'Sub/page.md': EDITED });
    await expectSettledFolder(host);
  },
);
