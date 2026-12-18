import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { NamespaceReplica } from './namespace-replica.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'symlinks-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-symlinks-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function link(path: string, target: string) {
  return registry.createSymlink({ path, target, attribution });
}

async function symlinkRows() {
  return (
    await db.query<{
      parent_folder_id: string | null;
      name: string;
      target: string;
      target_kind: string;
    }>(
      'SELECT parent_folder_id, name, target, target_kind FROM symlinks WHERE deleted_at IS NULL ORDER BY name',
    )
  ).rows;
}

test('a link to a page stores one row holding the target text as written and the page kind', async () => {
  await registry.create(storedDocumentPath('AGENTS.md'), attribution);

  const created = await link('CLAUDE.md', './AGENTS.md');

  expect(created).toMatchObject({
    ok: true,
    record: { path: 'CLAUDE.md', target: './AGENTS.md', targetKind: 'page' },
  });
  expect(await symlinkRows()).toEqual([
    { parent_folder_id: null, name: 'CLAUDE.md', target: './AGENTS.md', target_kind: 'page' },
  ]);
});

async function upload(folder: string, filename: string): Promise<void> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.sh',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'text/x-shellscript',
    uploadedBy: 'tester',
    uploadedVia: 'symlinks-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
}

test('links to a file and a folder store their kind, and a dangling link stores kind unknown', async () => {
  await upload('scripts', 'run.sh');
  await registry.createFolder({ path: '.agents/skills', attribution });
  await registry.createFolder({ path: '.claude', attribution });

  expect(await link('run.sh', 'scripts/run.sh')).toMatchObject({
    ok: true,
    record: { targetKind: 'file' },
  });
  expect(await link('.claude/skills', '../.agents/skills')).toMatchObject({
    ok: true,
    record: { path: '.claude/skills', target: '../.agents/skills', targetKind: 'folder' },
  });
  expect(await link('later.md', 'not-yet.md')).toMatchObject({
    ok: true,
    record: { targetKind: 'unknown' },
  });
  expect((await symlinkRows()).map((row) => [row.name, row.target, row.target_kind])).toEqual([
    ['later.md', 'not-yet.md', 'unknown'],
    ['run.sh', 'scripts/run.sh', 'file'],
    ['skills', '../.agents/skills', 'folder'],
  ]);
  expect(registry.listSymlinks().map((record) => record.path)).toEqual([
    '.claude/skills',
    'later.md',
    'run.sh',
  ]);
});

test('a page link to a file, and a file link to a page, are refused as a kind mismatch', async () => {
  await registry.create(storedDocumentPath('AGENTS.md'), attribution);
  await upload('', 'run.sh');
  await registry.createFolder({ path: 'docs', attribution });

  expect(await link('CLAUDE.md', 'run.sh')).toEqual({ ok: false, reason: 'kind-mismatch' });
  expect(await link('CLAUDE.md', 'docs')).toEqual({ ok: false, reason: 'kind-mismatch' });
  expect(await link('agents', 'AGENTS.md')).toEqual({ ok: false, reason: 'kind-mismatch' });
  expect(await symlinkRows()).toEqual([]);
});

test('targets outside the brain, absolute targets, reserved paths and own-ancestor folder links are each refused with their reason', async () => {
  await registry.createFolder({ path: 'a/b', attribution });
  await registry.create(storedDocumentPath('page.md'), attribution);

  expect(await link('a/up.md', '../../page.md')).toEqual({ ok: false, reason: 'outside-project' });
  expect(await link('abs.md', '/page.md')).toEqual({ ok: false, reason: 'absolute-target' });
  expect(await link('drive.md', 'C:/Users/x/.ssh/id_ed25519')).toEqual({
    ok: false,
    reason: 'absolute-target',
  });
  expect(await link('drive-relative.md', 'c:page.md')).toEqual({
    ok: false,
    reason: 'absolute-target',
  });
  expect(registry.checkSymlinkTarget('drive.md', 'C:/Users/x/.ssh/id_ed25519')).toEqual({
    ok: false,
    reason: 'absolute-target',
  });
  expect(await link('.openknowledge/x.md', '../page.md')).toEqual({
    ok: false,
    reason: 'reserved-path',
  });
  expect(await link('state', '.openknowledge')).toEqual({ ok: false, reason: 'reserved-path' });
  expect(await link('repo', '.git')).toEqual({ ok: false, reason: 'reserved-path' });
  expect(await link('back\\slash.md', 'page.md')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(await link('a/b/parent', '.')).toEqual({ ok: false, reason: 'into-own-ancestor' });
  expect(await link('a/b/grand', '..')).toEqual({ ok: false, reason: 'into-own-ancestor' });
  expect(await link('a/b/root', '../..')).toEqual({ ok: false, reason: 'into-own-ancestor' });
  expect(await link('a/sibling', 'b')).toMatchObject({ ok: true });
  expect((await symlinkRows()).map((row) => row.name)).toEqual(['sibling']);
});

test('a link whose own path is a credentials name is refused when created there or renamed there', async () => {
  await registry.create(storedDocumentPath('page.md'), attribution);

  expect(await link('.env', 'env.txt')).toEqual({ ok: false, reason: 'reserved-path' });
  expect(await link('home/.ssh/config', '../../page.md')).toEqual({
    ok: false,
    reason: 'reserved-path',
  });
  expect(await link('alias.md', 'page.md')).toMatchObject({ ok: true });
  expect(await registry.renameSymlink({ from: 'alias.md', to: '.env', attribution })).toEqual({
    ok: false,
    reason: 'reserved-path',
  });
  expect(registry.symlinkAt('alias.md')).toMatchObject({ target: 'page.md' });
  expect((await symlinkRows()).map((row) => row.name)).toEqual(['alias.md']);
});

test('a chain of links resolves at creation and a link onto a looping chain is refused', async () => {
  await registry.create(storedDocumentPath('page.md'), attribution);
  expect(await link('one.md', 'page.md')).toMatchObject({ ok: true });
  expect(await link('two.md', 'one.md')).toMatchObject({
    ok: true,
    record: { targetKind: 'page' },
  });
  expect(await link('ping', 'pong')).toMatchObject({ ok: true, record: { targetKind: 'unknown' } });
  expect(await link('pong', 'ping')).toEqual({ ok: false, reason: 'loop' });
  expect(await link('self', 'self')).toEqual({ ok: false, reason: 'loop' });
  expect(registry.symlinkAt('pong')).toBeUndefined();
});

test('a link name equal by fold to a doc, folder, asset or upload sibling is refused, and new entries cannot take a link name', async () => {
  await registry.create(storedDocumentPath('Notes.md'), attribution);
  await registry.createFolder({ path: 'Docs', attribution });
  await upload('', 'Run.sh');
  const held = await registry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now: 10,
    expiresAt: Date.now() + 60_000,
    hardExpiresAt: Date.now() + 120_000,
    declaredSize: 3,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 3,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'symlinks-test',
    idempotencyKey: undefined,
    requestHash: 'request-hash',
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: {
      kind: 'create',
      assetId: randomUUID(),
      folder: '',
      filename: 'held.png',
      sha256Claim: undefined,
    },
  });
  expect(held).toMatchObject({ kind: 'created', path: 'held.png' });

  for (const name of ['notes.md', 'docs', 'run.sh', 'HELD.png'])
    expect(await link(name, 'missing')).toEqual({ ok: false, reason: 'name-taken' });

  expect(await link('skills', 'missing')).toMatchObject({ ok: true });
  expect(await registry.createFolder({ path: 'skills', attribution })).toMatchObject({
    ok: false,
    reason: 'case-clash',
    clashesWith: 'skills',
  });
  expect(await registry.createFolder({ path: 'skills/x', attribution })).toMatchObject({
    ok: false,
    reason: 'case-clash',
  });
  expect(await link('guide.md', 'missing.md')).toMatchObject({ ok: true });
  expect(await registry.create(storedDocumentPath('guide.md'), attribution)).toMatchObject({
    ok: false,
    reason: 'case-clash',
    clashesWith: 'guide.md',
  });
  expect(await link('tool.sh', 'missing.sh')).toMatchObject({ ok: true });
  const asset = await registry.createAsset({
    folder: '',
    filename: 'tool.sh',
    ext: '.sh',
    sha256: 'cd'.repeat(32),
    byteLength: 3,
    contentType: 'text/x-shellscript',
    uploadedBy: 'tester',
    uploadedVia: 'symlinks-test',
    now: new Date(10),
  });
  expect(asset).toMatchObject({ ok: false, reason: 'case-clash' });
});

test('a link path is never found by the id lookups, and resolvePath answers only with the real name', async () => {
  await registry.create(storedDocumentPath('AGENTS.md'), attribution);
  await registry.createFolder({ path: 'real', attribution });
  await registry.create(storedDocumentPath('real/x.md'), attribution);
  await link('CLAUDE.md', 'AGENTS.md');
  await link('alias', 'real');

  for (const path of ['CLAUDE.md', 'alias', 'alias/x.md'].map(storedDocumentPath)) {
    expect(registry.idForPath(path)).toBeUndefined();
    expect(registry.lookupForLoad(path)).toBeUndefined();
  }
  expect(registry.resolvePath('CLAUDE.md')).toEqual(registry.resolvePath('AGENTS.md'));
  expect(registry.resolvePath('CLAUDE.md')).toMatchObject({ ok: true, path: 'AGENTS.md' });
  expect(registry.resolvePath('alias/x.md')).toMatchObject({ ok: true, path: 'real/x.md' });
  expect(registry.resolvePath('alias')).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.resolvePath('alias/y.md')).toEqual({ ok: false, reason: 'not-found' });
});

async function eventsOf(symlinkId: string) {
  return (
    await db.query<{
      op: string;
      doc_id: string | null;
      folder_id: string | null;
      from_name: string | null;
      to_name: string | null;
    }>(
      'SELECT op, doc_id, folder_id, from_name, to_name FROM catalog_events WHERE symlink_id = $1 ORDER BY actor_timestamp, rowid',
      [symlinkId],
    )
  ).rows;
}

test('a skill delete removes its links only when the manifest still exists', async () => {
  const path = '.agents/skills/tidy';
  const manifest = storedDocumentPath(`${path}/SKILL.md`);
  await registry.create(manifest, attribution);
  await registry.createFolder({ path: '.claude/skills', attribution });
  const linked = await link('.claude/skills/tidy', '../../.agents/skills/tidy');
  if (!linked.ok) throw new Error(linked.reason);
  const { symlinkId } = linked.record;
  const remove = () =>
    registry.delete({
      scope: 'subtree',
      path,
      requiredDocument: manifest,
      symlinksToRemove: [linked.record],
      attribution,
    });

  await registry.delete({ scope: 'doc', path: manifest, attribution });
  expect(await remove()).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.symlinkAt(linked.record.path)).toEqual(linked.record);
  expect((await eventsOf(symlinkId)).map(({ op }) => op)).toEqual(['create']);

  await registry.create(manifest, attribution);
  expect(await remove()).toMatchObject({ ok: true, removedSymlinks: [linked.record.path] });
  expect(registry.symlinkAt(linked.record.path)).toBeUndefined();
  expect(await symlinkRows()).toEqual([]);
  expect((await eventsOf(symlinkId)).map(({ op }) => op)).toEqual(['create', 'delete']);
});

test('link create, rename and remove each write one catalog event keyed by the link alone', async () => {
  await registry.create(storedDocumentPath('AGENTS.md'), attribution);
  await registry.createFolder({ path: 'tools', attribution });
  const created = await link('CLAUDE.md', 'AGENTS.md');
  if (!created.ok) throw new Error(created.reason);
  const { symlinkId } = created.record;

  expect(
    await registry.renameSymlink({ from: 'CLAUDE.md', to: 'tools/CLAUDE.md', attribution }),
  ).toMatchObject({ ok: true, from: 'CLAUDE.md', record: { path: 'tools/CLAUDE.md' } });
  expect(registry.symlinkAt('CLAUDE.md')).toBeUndefined();
  expect(registry.symlinkAt('tools/CLAUDE.md')).toMatchObject({ symlinkId, target: 'AGENTS.md' });
  expect(await registry.removeSymlink({ path: 'tools/CLAUDE.md', attribution })).toMatchObject({
    ok: true,
  });
  expect(registry.symlinkAt('tools/CLAUDE.md')).toBeUndefined();
  expect(await registry.removeSymlink({ path: 'tools/CLAUDE.md', attribution })).toEqual({
    ok: false,
    reason: 'not-found',
  });

  expect(await eventsOf(symlinkId)).toEqual([
    { op: 'create', doc_id: null, folder_id: null, from_name: null, to_name: 'CLAUDE.md' },
    {
      op: 'rename',
      doc_id: null,
      folder_id: null,
      from_name: 'CLAUDE.md',
      to_name: 'tools/CLAUDE.md',
    },
    { op: 'delete', doc_id: null, folder_id: null, from_name: 'tools/CLAUDE.md', to_name: null },
  ]);
  expect(registry.idForPath(storedDocumentPath('AGENTS.md'))).toBeDefined();
});

test('deleting a folder tombstones the links beneath it with the subtree time, and restoring the folder brings them back', async () => {
  await registry.createFolder({ path: 'outer/inner', attribution });
  await registry.create(storedDocumentPath('page.md'), attribution);
  await link('outer/inner/page.md', '../../page.md');
  await link('kept.md', 'page.md');

  const deleted = await registry.delete({ scope: 'subtree', path: 'outer', attribution });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  const tombstoned = await db.query<{ name: string; deleted_at: number | null }>(
    'SELECT name, deleted_at FROM symlinks ORDER BY name',
  );
  expect(tombstoned.rows).toEqual([
    { name: 'kept.md', deleted_at: null },
    { name: 'page.md', deleted_at: deleted.tombstone.deletedAt },
  ]);
  expect(registry.symlinkAt('outer/inner/page.md')).toBeUndefined();

  expect(
    await registry.restoreDeleted({ tombstone: deleted.tombstone, attribution }),
  ).toMatchObject({ ok: true });
  expect(registry.symlinkAt('outer/inner/page.md')).toMatchObject({ target: '../../page.md' });
  expect(registry.listSymlinks().map((record) => record.path)).toEqual([
    'kept.md',
    'outer/inner/page.md',
  ]);
});

test('a reopened registry loads the links from the store', async () => {
  await registry.create(storedDocumentPath('page.md'), attribution);
  await link('alias.md', 'page.md');

  const reopened = await createSqliteDocRegistry({ db, brainId });

  expect(reopened.symlinkAt('alias.md')).toMatchObject({ target: 'page.md', targetKind: 'page' });
  expect(await reopened.createSymlink({ path: 'ALIAS.md', target: 'x', attribution })).toEqual({
    ok: false,
    reason: 'name-taken',
  });
});

test('a deep link reads each chain target once without walking every prefix from the root', async ({
  onTestFinished,
}) => {
  const base = 'a/'.repeat(1000);
  expect(await registry.createFolder({ path: `${base}Real`, attribution })).toEqual({ ok: true });
  expect((await link(`${base}next`, 'Real')).ok).toBe(true);
  expect((await link(`${base}first`, './next')).ok).toBe(true);
  const folders = vi.spyOn(NamespaceReplica.prototype, 'resolveFolder');
  onTestFinished(() => folders.mockRestore());
  const links = vi.spyOn(NamespaceReplica.prototype, 'symlinkByFold');
  onTestFinished(() => links.mockRestore());

  expect(registry.symlinkResolution(`${base}FIRST`)).toMatchObject({ kind: 'folder' });
  expect.soft(links.mock.calls.filter(([, name]) => name === 'next')).toHaveLength(1);
  expect(folders.mock.calls.reduce((sum, [path]) => sum + path.length, 0)).toBeLessThan(
    5 * base.length,
  );
});

test('checks a proposed link once along its exact path, including folders pending creation', async ({
  onTestFinished,
}) => {
  const base = 'a/'.repeat(1000);
  expect(await registry.createFolder({ path: `${base}Real`, attribution })).toEqual({ ok: true });
  const folders = vi.spyOn(NamespaceReplica.prototype, 'resolveFolder');
  onTestFinished(() => folders.mockRestore());
  expect(registry.checkSymlinkTarget(`${base}Alias`, 'Real')).toEqual({
    ok: true,
    targetKind: 'folder',
    hops: 1,
  });
  expect(folders.mock.calls.reduce((sum, [path]) => sum + path.length, 0)).toBeLessThan(
    5 * base.length,
  );
  expect(registry.checkSymlinkTarget('pending/Alias', './x/../Alias')).toEqual({
    ok: false,
    reason: 'loop',
  });
  expect(registry.checkSymlinkTarget('pending/Alias', 'alias')).toEqual({
    ok: true,
    targetKind: 'unknown',
    hops: 1,
  });
});

test('nested page links check the final document without walking its parents at every hop', async () => {
  const base = 'deep/'.repeat(100);
  const page = await registry.create(storedDocumentPath(`${base}Page.md`), attribution);
  if (!page.ok) throw new Error(page.reason);
  let name = 'Page.md';
  for (let i = 0; i < 10; i++) {
    const next = `link${i}.md`;
    expect((await link(base + next, name)).ok).toBe(true);
    name = next;
  }
  using folders = vi.spyOn(NamespaceReplica.prototype, 'resolveFolder');
  expect(registry.symlinkResolution(base + name)).toEqual({ kind: 'document', id: page.id });
  expect(folders.mock.calls.reduce((sum, [path]) => sum + path.length, 0)).toBeLessThan(
    5 * base.length,
  );
});

test('only asset targets accept normalized parent spelling and folded file names', async () => {
  await upload('Café', 'Run.sh');
  await registry.create(storedDocumentPath('Café/Page.md'), attribution);
  expect((await link('script', 'Cafe\u0301/RUN.SH')).ok).toBe(true);
  expect(registry.symlinkResolution('script')).toMatchObject({ kind: 'asset' });
  expect(registry.symlinkTargetState('script')).toEqual({ targetKind: 'asset', broken: false });
  expect((await link('alias.md', 'Cafe\u0301/Page.md')).ok).toBe(true);
  expect(registry.symlinkResolution('alias.md')).toBeNull();
  expect(registry.symlinkTargetState('alias.md')).toEqual({ targetKind: 'unknown', broken: true });
  expect(registry.symlinkResolution('missing')).toBeUndefined();
});
