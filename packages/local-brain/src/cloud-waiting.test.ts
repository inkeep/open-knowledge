import { describe, expect, test } from 'vitest';
import {
  moveNameClashes,
  notConnectedBySeed,
  type PageFileObservation,
  type PageFileOnDisk,
  pageHolds,
  type WaitingEvidence,
  type WaitingRow,
  waitingPages,
} from './cloud-waiting.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import type { PublicationFailure } from './publication-failure.ts';

const QUIET_PASS: LocalFileSyncPass = {
  accepted: 0,
  conflicts: [],
  namespaceChanges: [],
  shadowed: [],
  projection: { settled: 0, conflicts: [] },
};

const NO_SCAN = { unreadableDocuments: [], unavailableDocuments: [], unsentNameClashes: [] };

const row = (path: string, reason: string, mappedAtOwnPath: boolean): WaitingRow => ({
  docId: `doc:${path}`,
  path,
  reason,
  mappedAtOwnPath,
});

const settledWith = (pass: Partial<LocalFileSyncPass>) => ({
  pass: { ...QUIET_PASS, ...pass },
  pathOf: (docId: string) => docId.replace(/^doc:/, ''),
  tolerate: () => false,
});

describe('waiting pages found before the move', () => {
  test('a recorded edit is a changed file when its file is mapped at the page path and an outside file when it is not, and a reason no rule knows is unrecognized', () => {
    expect(
      waitingPages({
        rows: [
          row('notes/a.md', 'external-edit', true),
          row('notes/b.md', 'publication-destination-changed', false),
          row('notes/c.md', 'publication-recovery-refused:not-regular-file', true),
          row('notes/d.md', 'quarantine', true),
        ],
        scan: NO_SCAN,
        leftOut: [],
      }),
    ).toEqual([
      { cause: 'file-changed', paths: ['notes/a.md'] },
      { cause: 'outside-file', paths: ['notes/b.md'] },
      { cause: 'unrecognized', paths: ['notes/d.md'] },
      { cause: 'write-interrupted', paths: ['notes/c.md'] },
    ]);
  });

  test('a page file that is not UTF-8 is listed as such, and each clashing name the move does not send is listed as a refused name', () => {
    expect(
      waitingPages({
        rows: [],
        scan: {
          unreadableDocuments: ['bytes.md'],
          unavailableDocuments: [],
          unsentNameClashes: ['NOTES.mdx', 'notes.mdx'],
        },
        leftOut: [],
      }),
    ).toEqual([
      { cause: 'not-utf8', paths: ['bytes.md'] },
      { cause: 'refused-name', paths: ['NOTES.mdx', 'notes.mdx'] },
    ]);
  });
});

describe('name clashes and what the move sends', () => {
  test('a clash among the pages and attachments the move sends blocks it, while a clashing file it does not send is left to wait and the page it clashes with is not named', () => {
    const sent = {
      documents: ['Notes.md', 'guide/setup.md'],
      attachments: ['Photo.png', 'photo.png', 'Guide/diagram.png'],
    };
    const onDisk = ['Notes.md', 'NOTES.mdx', 'Photo.png', 'photo.png', 'Guide', 'guide'];

    expect(moveNameClashes(sent, onDisk)).toEqual({
      blocking: ['Guide', 'Photo.png', 'guide', 'photo.png'],
      unsent: ['NOTES.mdx'],
    });
  });

  test('pages and attachments whose names differ from each other in more than letter case block nothing', () => {
    expect(
      moveNameClashes({ documents: ['Notes.md', 'plan.md'], attachments: ['notes.png'] }, []),
    ).toEqual({ blocking: [], unsent: [] });
  });
});

describe('waiting pages found by the export gate', () => {
  test('a Git operation, or an unsettled pass, that names no file is not listed and holds nothing', () => {
    expect(
      waitingPages({
        rows: [],
        scan: NO_SCAN,
        leftOut: [],
        settled: settledWith({ fenced: { reasons: ['merge'] }, namespaceChanges: [] }),
      }),
    ).toEqual([]);
  });

  test('a conflict with no recorded reason is unrecognized beside a Git operation, which names nothing', () => {
    expect(
      waitingPages({
        rows: [],
        scan: NO_SCAN,
        leftOut: [],
        settled: settledWith({ conflicts: ['doc:a.md'], fenced: { reasons: ['merge'] } }),
      }),
    ).toEqual([{ cause: 'unrecognized', paths: ['a.md'] }]);
  });

  test('a held entry in the way of a page is listed by its hazard, and a held attachment name is not a waiting page', () => {
    expect(
      waitingPages({
        rows: [],
        scan: NO_SCAN,
        leftOut: [],
        settled: settledWith({
          heldNames: [
            { relPath: 'linked.md', kind: 'document', hazard: 'symlink' },
            { relPath: 'shared.md', kind: 'document', hazard: 'hard-link' },
            { relPath: 'pipe.md', kind: 'document', hazard: 'file-type' },
            { relPath: 'CON.md', kind: 'document', hazard: 'device-name' },
            { relPath: 'aux.png', kind: 'file', hazard: 'device-name' },
          ],
        }),
      }),
    ).toEqual([
      { cause: 'hard-link', paths: ['shared.md'] },
      { cause: 'not-a-file', paths: ['pipe.md'] },
      { cause: 'symlink', paths: ['linked.md'] },
      { cause: 'unportable-name', paths: ['CON.md'] },
    ]);
  });

  test('a page found under several causes is listed once, under the strictest, so a recorded edit whose file can no longer be read is a file that is unavailable', () => {
    expect(
      waitingPages({
        rows: [row('plan.md', 'external-edit', true)],
        scan: NO_SCAN,
        leftOut: [],
        settled: settledWith({ projection: { settled: 0, conflicts: ['doc:plan.md'] } }),
        pageFiles: [
          {
            docId: 'doc:plan.md',
            path: 'plan.md',
            mapped: true,
            brainText: '# Plan\n',
            onDisk: { kind: 'unreadable' },
          },
        ],
      }),
    ).toEqual([{ cause: 'file-unavailable', paths: ['plan.md'] }]);
  });
});

describe('the cause each kind of evidence is listed under', () => {
  const fromRow = (path: string, reason: string, mappedAtOwnPath: boolean): WaitingEvidence => ({
    rows: [row(path, reason, mappedAtOwnPath)],
    scan: NO_SCAN,
    leftOut: [],
  });
  const fromPass = (pass: Partial<LocalFileSyncPass>): WaitingEvidence => ({
    rows: [],
    scan: NO_SCAN,
    leftOut: [],
    settled: settledWith(pass),
  });
  const failedAt = (relPath: string, failure: PublicationFailure): Partial<LocalFileSyncPass> => ({
    projection: {
      settled: 0,
      conflicts: [],
      failedPublications: [{ docId: `doc:${relPath}`, relPath, ...failure }],
    },
  });
  const fromPageFile = (path: string, onDisk: PageFileOnDisk): WaitingEvidence => ({
    rows: [],
    scan: NO_SCAN,
    leftOut: [],
    pageFiles: [{ docId: `doc:${path}`, path, mapped: true, brainText: '# Page\n', onDisk }],
  });

  test.for([
    {
      input: 'a recorded delete not applied on disk',
      evidence: fromRow('gone.md', 'external-deletion', true),
      cause: 'disk-change-not-applied',
      path: 'gone.md',
    },
    {
      input: 'a file changed while written, mapped',
      evidence: fromRow('raced.md', 'changed-during-publication', true),
      cause: 'file-changed',
      path: 'raced.md',
    },
    {
      input: 'a renamed page edited outside, unmapped',
      evidence: fromRow('renamed.md', 'rename-versus-external-edit', false),
      cause: 'outside-file',
      path: 'renamed.md',
    },
    {
      input: 'a disk rename the settled pass skipped',
      evidence: fromPass({ namespaceChanges: ['moved.md'] }),
      cause: 'disk-change-not-applied',
      path: 'moved.md',
    },
    {
      input: 'a link the settled pass refused',
      evidence: fromPass({ refusedLinks: ['linked.md'] }),
      cause: 'symlink',
      path: 'linked.md',
    },
    {
      input: 'a file the settled pass could not read',
      evidence: fromPass({ unreadable: ['bytes.md'] }),
      cause: 'not-utf8',
      path: 'bytes.md',
    },
    {
      input: 'a held name that clashes with another',
      evidence: fromPass({
        heldNames: [
          { relPath: 'Clash.md', kind: 'document', hazard: 'name-clash', clashesWith: 'clash.md' },
        ],
      }),
      cause: 'refused-name',
      path: 'Clash.md',
    },
    {
      input: 'a write refused with no change needed',
      evidence: fromPass(failedAt('locked.md', { code: 'EACCES', message: 'permission denied' })),
      cause: 'file-unavailable',
      path: 'locked.md',
    },
    {
      input: 'a write held by an old folder on disk',
      evidence: fromPass(
        failedAt('new/page.md', {
          message: 'old folder still on disk',
          needs: { kind: 'old-folder-on-disk', relPath: 'old' },
        }),
      ),
      cause: 'disk-change-not-applied',
      path: 'new/page.md',
    },
    {
      input: 'a write held by a folder at its path',
      evidence: fromPass(
        failedAt('folder.md', {
          message: 'a folder is in the way',
          needs: { kind: 'folder-at-path' },
        }),
      ),
      cause: 'not-a-file',
      path: 'folder.md',
    },
    {
      input: 'a write held by a link loop',
      evidence: fromPass(
        failedAt('loop.md', { message: 'too many links', needs: { kind: 'link-loop' } }),
      ),
      cause: 'symlink',
      path: 'loop.md',
    },
    {
      input: 'a folder replaced by a non-folder',
      evidence: fromPass({
        projection: {
          settled: 0,
          conflicts: [],
          heldFolders: [{ folderId: 'folder:dir', relPath: 'dir', reason: 'folder-replaced' }],
        },
      }),
      cause: 'not-a-file',
      path: 'dir',
    },
    {
      input: 'a page file that cannot be read',
      evidence: fromPageFile('busy.md', { kind: 'unreadable' }),
      cause: 'file-unavailable',
      path: 'busy.md',
    },
    {
      input: 'a page path whose entry cannot be looked up',
      evidence: fromPageFile('locked/page.md', { kind: 'unavailable' }),
      cause: 'file-unavailable',
      path: 'locked/page.md',
    },
    {
      input: 'a page file misspelled on disk',
      evidence: fromPageFile('Notes.md', { kind: 'misspelled' }),
      cause: 'refused-name',
      path: 'Notes.md',
    },
  ] as const)('$input is listed as $cause', ({ evidence, cause, path }) => {
    expect(waitingPages(evidence)).toEqual([{ cause, paths: [path] }]);
  });
});

describe('a differing page file with no recorded conflict', () => {
  const observed = (path: string, mapped: boolean): PageFileObservation => ({
    docId: `doc:${path}`,
    path,
    mapped,
    brainText: '# Page\n\nThe brain text.\n',
    onDisk: {
      kind: 'file',
      bytes: new TextEncoder().encode('# Page\n\nThe disk text.\n'),
      text: '# Page\n\nThe disk text.\n',
      holdsSyncedBytes: false,
    },
  });

  test('waits only when no mapping ties it to the page yet, since the local brain takes in a mapped file by its own rules', () => {
    expect(
      waitingPages({
        rows: [],
        scan: NO_SCAN,
        leftOut: [],
        pageFiles: [observed('mapped.md', true), observed('new.md', false)],
      }),
    ).toEqual([{ cause: 'outside-file', paths: ['new.md'] }]);
  });
});

describe('a page the move leaves out', () => {
  test('is never listed as waiting, whatever its cause, since it does not move', () => {
    expect(
      waitingPages({
        rows: [
          row('ignored/edited.md', 'external-edit', true),
          row('ignored/quarantined.md', 'quarantine', true),
          row('kept.md', 'external-edit', true),
        ],
        scan: {
          unreadableDocuments: ['ignored/other.md'],
          unavailableDocuments: [],
          unsentNameClashes: [],
        },
        leftOut: ['ignored/edited.md', 'ignored/other.md', 'ignored/quarantined.md'],
      }),
    ).toEqual([{ cause: 'file-changed', paths: ['kept.md'] }]);
  });
});

describe('which waiting pages the move carries as a hold', () => {
  const page = (path: string, onDisk: PageFileOnDisk): PageFileObservation => ({
    docId: `doc:${path}`,
    path,
    mapped: true,
    brainText: '# Page\n',
    onDisk,
  });
  const text = (value: string): PageFileOnDisk => ({
    kind: 'file',
    bytes: new TextEncoder().encode(value),
    text: value,
    holdsSyncedBytes: false,
  });

  test('a page held by its own record or by the pass carries its cause when a regular file is at its path, even one that cannot be read or looked at, and an empty path carries one only for a file deleted on disk, not for an old folder still on disk', () => {
    const rows = [
      row('edited.md', 'external-edit', true),
      row('deleted.md', 'external-deletion', true),
      row('interrupted.md', 'unaccounted-file', true),
    ];
    const pageFiles = [
      page('edited.md', text('# Edited on disk\n')),
      page('deleted.md', { kind: 'missing' }),
      page('interrupted.md', { kind: 'missing' }),
      page('new/page.md', { kind: 'missing' }),
      page('Spelled.md', { kind: 'misspelled' }),
      page('busy.md', { kind: 'unreadable' }),
      page('shut/away.md', { kind: 'unavailable' }),
      page('bytes.md', {
        kind: 'file',
        bytes: new Uint8Array([0xff]),
        text: null,
        holdsSyncedBytes: false,
      }),
      page('linked.md', { kind: 'symlink' }),
      page('kept.md', text('# Page\n')),
    ];
    const waiting = waitingPages({
      rows,
      scan: NO_SCAN,
      leftOut: [],
      settled: settledWith({
        projection: {
          settled: 0,
          conflicts: [],
          failedPublications: [
            {
              docId: 'doc:new/page.md',
              relPath: 'new/page.md',
              message: 'old folder still on disk',
              needs: { kind: 'old-folder-on-disk', relPath: 'old' },
            },
          ],
        },
      }),
      pageFiles,
    });
    expect(waiting).toContainEqual({
      cause: 'disk-change-not-applied',
      paths: ['deleted.md', 'new/page.md'],
    });

    expect(Object.fromEntries(pageHolds(waiting, pageFiles, rows))).toEqual({
      'doc:edited.md': 'file-changed',
      'doc:deleted.md': 'disk-change-not-applied',
      'doc:Spelled.md': 'refused-name',
      'doc:busy.md': 'file-unavailable',
      'doc:shut/away.md': 'file-unavailable',
    });
  });

  test('an empty path whose file was deleted on disk carries the deletion as its hold, though a stricter record for the same page lists it under another cause', () => {
    const rows = [
      row('deleted.md', 'external-deletion', true),
      row('deleted.md', 'unaccounted-file', true),
    ];
    const pageFiles = [page('deleted.md', { kind: 'missing' })];
    const waiting = waitingPages({ rows, scan: NO_SCAN, leftOut: [], pageFiles });
    expect(waiting).toEqual([{ cause: 'write-interrupted', paths: ['deleted.md'] }]);

    expect(Object.fromEntries(pageHolds(waiting, pageFiles, rows))).toEqual({
      'doc:deleted.md': 'disk-change-not-applied',
    });
  });
});

describe('what the seed could not connect', () => {
  test('each skip that leaves a file on disk is listed by its cause, a skip with nothing left behind is not, and a path whose hold was written is not listed again', () => {
    expect(
      notConnectedBySeed({
        skipped: [
          { relPath: 'gone.md', reason: 'absent' },
          { relPath: 'Notes.md', reason: 'spelling-mismatch' },
          { relPath: 'busy.md', reason: 'unreadable' },
          { relPath: 'linked.md', reason: 'refused' },
          { relPath: 'Held.md', reason: 'spelling-mismatch' },
        ],
        held: ['Held.md'],
      }),
    ).toEqual([
      { cause: 'file-unavailable', paths: ['busy.md'] },
      { cause: 'not-a-file', paths: ['linked.md'] },
      { cause: 'refused-name', paths: ['Notes.md'] },
    ]);
  });
});
