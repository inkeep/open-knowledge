import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOCUMENT_NOTICE_ACTOR,
  documentNoticeWorkspace,
  HOST_DOCUMENT_NOTICE_REASON,
} from '@inkeep/openknowledge-local-brain';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  registerExternalSkill,
  unregisterExternalSkill,
} from '../../server/src/external-skill-registry.ts';
import { createHostDocumentNotices } from './host-document-notices.ts';
import { StoreDocumentNotices } from './store-document-notices.ts';

const SKILL = '__extskill__/demo';

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-host-document-notices-')));
  registerExternalSkill('demo', join(root, 'demo'));
  onTestFinished(() => unregisterExternalSkill('demo'));
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  onTestFinished(async () => {
    try {
      await db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
  const signal = vi.fn();
  const recorder = createHostDocumentNotices({
    db,
    brainId,
    projectDir: root,
    homedirOverride: root,
    signal,
  });
  const notices = new StoreDocumentNotices(db, brainId, () => {});
  return { recorder, notices, signal, db, brainId };
}

async function storedDetails(db: Awaited<ReturnType<typeof project>>['db'], brainId: string) {
  const { rows } = await db.query<{ detail: string }>(
    'SELECT detail FROM notice WHERE workspace_id = ? ORDER BY id',
    [documentNoticeWorkspace(brainId)],
  );
  return rows.map((row): unknown => JSON.parse(row.detail));
}

async function listed(notices: StoreDocumentNotices) {
  return (
    await notices.list({ after: undefined, limit: 50, includeTotalCount: false })
  ).notices.map(({ notice }) => notice);
}

test('a backup of a host-owned document is noticed with the file it was written to', async () => {
  const { recorder, notices, signal } = await project();
  recorder.noticeBackup(SKILL, 'theirs', 'check_failed', {
    abs: '/backups/SKILL.md',
    display: '~/backups/SKILL.md',
  });

  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  expect(await listed(notices)).toEqual([
    expect.objectContaining({
      path: SKILL,
      file: 'demo/SKILL.md',
      kind: 'moved_to_backup',
      side: 'theirs',
      reason: 'check_failed',
      backup: '~/backups/SKILL.md',
      events: 1,
    }),
  ]);
});

test('a host-owned document’s notice is dismissed by its skill name, not by the file shown for it', async () => {
  const { recorder, notices, signal } = await project();
  recorder.noticeBackup(SKILL, 'theirs', 'check_failed', {
    abs: '/backups/SKILL.md',
    display: '~/backups/SKILL.md',
  });
  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  const [notice] = await listed(notices);
  if (notice === undefined) throw new Error('The backup was not noticed');

  expect(await notices.dismiss('demo/SKILL.md', notice.id)).toBe(false);
  expect(await notices.dismiss(SKILL, notice.id)).toBe(true);
  expect(await listed(notices)).toEqual([]);
});

test('a collision in a host-owned document is noticed with what was kept from each side', async () => {
  const { recorder, notices, signal } = await project();
  recorder.bothKept(SKILL, [
    { blockIndex: 0, base: 'base', ours: 'here', theirs: 'outside', landed: 'both' },
    { blockIndex: 1, base: 'gone', ours: '', theirs: 'edited', landed: 'theirs' },
  ]);

  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  expect(await listed(notices)).toEqual([
    expect.objectContaining({
      path: SKILL,
      kind: 'both_kept',
      kept: { duplicated: 1, restoredDeletedHere: 1, restoredDeletedOutside: 0 },
    }),
  ]);
});

test('a backup notice an earlier release stored reads in the current spelling, and the next backup of that document counts on it', async () => {
  const { recorder, notices, signal, db, brainId } = await project();
  await db.query(
    'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
    [
      documentNoticeWorkspace(brainId),
      DOCUMENT_NOTICE_ACTOR,
      HOST_DOCUMENT_NOTICE_REASON,
      JSON.stringify({
        docName: SKILL,
        file: 'demo/SKILL.md',
        firstAt: '2026-12-01T08:00:00.000Z',
        lastAt: '2026-12-01T08:00:00.000Z',
        events: 1,
        kind: 'moved-to-backup',
        side: 'theirs',
        reason: 'conflict-markers',
        backup: '~/backups/earlier.md',
      }),
    ],
  );

  expect(await listed(notices)).toEqual([
    expect.objectContaining({
      path: SKILL,
      kind: 'moved_to_backup',
      side: 'theirs',
      reason: 'conflict_markers',
      backup: '~/backups/earlier.md',
      createdAt: '2026-12-01T08:00:00.000Z',
      events: 1,
    }),
  ]);

  recorder.noticeBackup(SKILL, 'theirs', 'no_base', {
    abs: '/backups/SKILL.md',
    display: '~/backups/SKILL.md',
  });

  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  expect(await listed(notices)).toEqual([
    expect.objectContaining({
      kind: 'moved_to_backup',
      reason: 'no_base',
      backup: '~/backups/SKILL.md',
      createdAt: '2026-12-01T08:00:00.000Z',
      events: 2,
    }),
  ]);
  expect(await storedDetails(db, brainId)).toEqual([
    expect.objectContaining({
      kind: 'moved-to-backup',
      reason: 'no-base',
      backup: '~/backups/SKILL.md',
      firstAt: '2026-12-01T08:00:00.000Z',
      events: 2,
    }),
  ]);
});

test('a both-kept notice an earlier release stored reads in the current spelling', async () => {
  const { notices, db, brainId } = await project();
  const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };
  await db.query(
    'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
    [
      documentNoticeWorkspace(brainId),
      DOCUMENT_NOTICE_ACTOR,
      HOST_DOCUMENT_NOTICE_REASON,
      JSON.stringify({
        docName: SKILL,
        file: 'demo/SKILL.md',
        firstAt: '2026-12-01T08:00:00.000Z',
        lastAt: '2026-12-01T08:00:00.000Z',
        events: 1,
        kind: 'both-kept',
        kept,
      }),
    ],
  );

  expect(await listed(notices)).toEqual([
    expect.objectContaining({ path: SKILL, kind: 'both_kept', kept }),
  ]);
});

test('a notice is stored in the spelling an earlier release reads, so a rollback keeps it apart from a collision notice', async () => {
  const { recorder, notices, signal, db, brainId } = await project();
  recorder.noticeBackup(SKILL, 'theirs', 'outside_settings_invalid', {
    abs: '/backups/SKILL.md',
    display: '~/backups/SKILL.md',
  });
  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  recorder.bothKept(SKILL, [
    { blockIndex: 0, base: 'base', ours: 'here', theirs: 'outside', landed: 'both' },
  ]);
  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(2));

  expect(await storedDetails(db, brainId)).toEqual([
    expect.objectContaining({
      kind: 'moved-to-backup',
      side: 'theirs',
      reason: 'outside-settings-invalid',
      backup: '~/backups/SKILL.md',
    }),
    expect.objectContaining({ kind: 'both-kept' }),
  ]);
  expect((await listed(notices)).map((notice) => notice.kind).sort()).toEqual([
    'both_kept',
    'moved_to_backup',
  ]);
});

test('notices list newest createdAt first, then id descending, a page at a time, whatever order they were stored in', async () => {
  const { notices, db, brainId } = await project();
  const stored = async (path: string, firstAt: string) => {
    await db.query(
      'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
      [
        documentNoticeWorkspace(brainId),
        DOCUMENT_NOTICE_ACTOR,
        'document-not-utf8',
        JSON.stringify({ docName: path, file: path, firstAt, dismissed: false }),
      ],
    );
  };
  await stored('later.md', '2026-03-01T00:00:00.000Z');
  await stored('earliest.md', '2026-01-01T00:00:00.000Z');
  await stored('tied-low.md', '2026-02-01T00:00:00.000Z');
  await stored('tied-high.md', '2026-02-01T00:00:00.000Z');

  const walked: string[] = [];
  let after: Parameters<StoreDocumentNotices['list']>[0]['after'];
  for (;;) {
    const page = await notices.list({ after, limit: 2, includeTotalCount: true });
    expect(page.totalCount).toBe(4);
    walked.push(...page.notices.map(({ notice }) => notice.path));
    const last = page.notices.at(-1);
    if (page.notices.length < 2 || last === undefined) break;
    after = last.position;
  }

  expect(walked).toEqual(['later.md', 'tied-high.md', 'tied-low.md', 'earliest.md']);
});

test('notices recorded in one millisecond list by their numeric id, across 9 to 10 and 99 to 100', async () => {
  const { notices, db, brainId } = await project();
  const firstAt = '2026-02-01T00:00:00.000Z';
  for (let index = 1; index <= 101; index++)
    await db.query(
      'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
      [
        documentNoticeWorkspace(brainId),
        DOCUMENT_NOTICE_ACTOR,
        'document-not-utf8',
        JSON.stringify({
          docName: `doc-${index}.md`,
          file: `doc-${index}.md`,
          firstAt,
          dismissed: false,
        }),
      ],
    );

  const walked: number[] = [];
  let after: Parameters<StoreDocumentNotices['list']>[0]['after'];
  for (;;) {
    const page = await notices.list({ after, limit: 7, includeTotalCount: false });
    walked.push(...page.notices.map(({ position }) => position.id));
    const last = page.notices.at(-1);
    if (page.notices.length < 7 || last === undefined) break;
    after = last.position;
  }

  expect(walked).toEqual(Array.from({ length: 101 }, (_, index) => 101 - index));
});

test('a page refills past a whole batch of dismissed notices, advancing past them to the next shown one', async () => {
  const { notices, db, brainId } = await project();
  const stored = async (path: string, firstAt: string, dismissed: boolean) => {
    await db.query(
      'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, NULL, ?, ?, ?, NULL)',
      [
        documentNoticeWorkspace(brainId),
        DOCUMENT_NOTICE_ACTOR,
        'document-not-utf8',
        JSON.stringify({ docName: path, file: path, firstAt, dismissed }),
      ],
    );
  };
  await stored('shown-newest.md', '2026-03-05T00:00:00.000Z', false);
  await stored('dismissed-a.md', '2026-03-04T00:00:00.000Z', true);
  await stored('dismissed-b.md', '2026-03-03T00:00:00.000Z', true);
  await stored('dismissed-c.md', '2026-03-02T00:00:00.000Z', true);
  await stored('shown-oldest.md', '2026-03-01T00:00:00.000Z', false);

  const page = await notices.list({ after: undefined, limit: 2, includeTotalCount: true });

  expect(page.notices.map(({ notice }) => notice.path)).toEqual([
    'shown-newest.md',
    'shown-oldest.md',
  ]);
  expect(page.totalCount).toBe(2);
});
