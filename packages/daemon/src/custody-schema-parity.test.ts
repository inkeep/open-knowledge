import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fixtureSql, writeCustody } from './custody-fixtures.test-helper.ts';
import { type SchemaFacts, schemaDifferences, schemaFacts } from './custody-schema-shape.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonLogger } from './logger.ts';

const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function rejectsMalformedUpload(db: DatabaseSync): readonly boolean[] {
  const insert = (
    replaceAssetId: string | null,
    ifMatch: string | null,
    uploadId: string | null,
  ) => {
    try {
      db.prepare(
        `INSERT INTO asset_upload (workspace_id, rel_path_fold, rel_path, cloud_name,
             replace_asset_id, if_match, idempotency_key, upload_id, mode, part_size, part_count,
             part_sha256s, sha256, inode, size, file_modified_at, created_at)
           VALUES ('ws', ?, 'a.png', 'a.png', ?, ?, 'key', ?, NULL, NULL, NULL, '{}', 'x', 1, 1, 1, 1)`,
      ).run(`${replaceAssetId}${ifMatch}${uploadId}`, replaceAssetId, ifMatch, uploadId);
      return false;
    } catch {
      return true;
    }
  };
  return [insert(null, null, null), insert('asset', null, null), insert(null, null, 'up-1')];
}

function rejectsHalfALinkFix(db: DatabaseSync): readonly boolean[] {
  const insert = (
    documentPath: string,
    fixTo: string | null,
    fixTrigger: string | null,
    removing: number,
  ) => {
    try {
      db.prepare(
        `INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, created_at,
             local_fold, local_path, sha256, fix_to, fix_trigger, removing)
           VALUES ('ws', 'a.png', 'a.png', ?, 1, 'a.png', 'a.png', 'x', ?, ?, ?)`,
      ).run(documentPath, fixTo, fixTrigger, removing);
      return false;
    } catch {
      return true;
    }
  };
  return [
    insert('settled', null, null, 0),
    insert('pending', 'b.png', 'naming', 0),
    insert('removing', 'b.png', 'naming', 1),
    insert('no-trigger', 'b.png', null, 0),
    insert('no-target', null, 'naming', 0),
    insert('not-a-flag', null, null, 2),
  ];
}

function rejectsPartialLinkStat(db: DatabaseSync): readonly boolean[] {
  const insert = (
    documentPath: string,
    inode: number | null,
    size: number | null,
    mtimeMs: number | null,
  ) => {
    try {
      db.prepare(
        `INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, created_at,
             local_fold, local_path, local_inode, local_size, local_file_modified_at, sha256)
           VALUES ('ws', 'a.png', 'a.png', ?, 1, 'a.png', 'a.png', ?, ?, ?, 'x')`,
      ).run(documentPath, inode, size, mtimeMs);
      return false;
    } catch {
      return true;
    }
  };
  return [
    insert('out-of-lineage', null, null, null),
    insert('in-lineage', 7, 2_950, 1_791_000_000_123.5),
    insert('no-size', 7, null, 1),
    insert('no-mtime', 7, 2_950, null),
    insert('no-inode', null, 2_950, 1),
  ];
}

function rejectsUnknownEndMode(db: DatabaseSync): readonly boolean[] {
  const insert = (uploadId: string, mode: string) => {
    try {
      db.prepare(
        `INSERT INTO asset_owed_end (workspace_id, upload_id, owner, mode, recorded_at)
           VALUES ('ws', ?, 'principal-a', ?, 1)`,
      ).run(uploadId, mode);
      return false;
    } catch {
      return true;
    }
  };
  return [insert('up-1', 'abandon'), insert('up-2', 'discard'), insert('up-3', 'expire')];
}

function rejectsUnknownLinkForm(db: DatabaseSync): readonly boolean[] {
  const insert = (relPath: string, diskForm: string, diskType: string | null) => {
    try {
      db.prepare(
        `INSERT INTO symlink_custody (workspace_id, rel_path_fold, rel_path, target, disk_target,
             disk_form, disk_type, inode, seq)
           VALUES ('ws', ?, ?, '../docs', '../docs', ?, ?, NULL, 1)`,
      ).run(relPath, relPath, diskForm, diskType);
      return false;
    } catch {
      return true;
    }
  };
  return [
    insert('symlink', 'symlink', null),
    insert('junction', 'junction', 'dir'),
    insert('managed-copy', 'managed-copy', 'file'),
    insert('file-link', 'symlink', 'file'),
    insert('hard-link', 'hardlink', null),
    insert('reparse', 'symlink', 'reparse'),
  ];
}

const DAEMON_ONLY_TABLES = [
  'asset_alias',
  'asset_divergence',
  'asset_drain_mark',
  'asset_hold',
  'asset_link',
  'asset_owed_end',
  'asset_upload',
  'asset_upload_limits',
  'binding_git_policy',
  'binding_local_step',
  'binding_review',
  'binding_review_state',
  'binding_safety',
  'binding_safety_hold',
  'binding_staged_choice',
  'binding_unacked_push',
  'folder_sync_batch',
  'folder_sync_binding',
  'folder_sync_operation',
  'page_demotion',
  'recovery_episode',
  'recovery_operation',
  'staging_copy',
];

function tablesOf(facts: SchemaFacts): ReadonlySet<string> {
  return new Set([...facts].flatMap((fact) => /^table (\w+)$/.exec(fact)?.[1] ?? []));
}

function factsAbout(tables: ReadonlySet<string>, facts: SchemaFacts): SchemaFacts {
  return new Set([...facts].filter((fact) => tables.has(/^table (\w+)/.exec(fact)?.[1] ?? '')));
}

describe('custody.db and the brain database', () => {
  let dir: string;
  let created: DatabaseSync;
  let upgraded: DatabaseSync;
  let brain: DatabaseSync;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-parity-'));
    CustodyStore.open(join(dir, 'created.db'), { logger: SILENT }).close();
    created = new DatabaseSync(join(dir, 'created.db'));
    writeCustody(join(dir, 'upgraded.db'), fixtureSql('custody-v26-upgraded'));
    CustodyStore.open(join(dir, 'upgraded.db'), { logger: SILENT }).close();
    upgraded = new DatabaseSync(join(dir, 'upgraded.db'));
    brain = new DatabaseSync(':memory:');
    for (const migration of migrations)
      for (const statement of migration.sql) brain.exec(statement);
  });

  afterAll(() => {
    for (const db of [created, upgraded, brain]) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('hold the same shape for every table they share, apart from the two lookup indexes only the daemon uses', () => {
    const custodyFacts = schemaFacts(created);
    const brainFacts = schemaFacts(brain);
    const shared = tablesOf(custodyFacts).intersection(tablesOf(brainFacts));

    expect([...tablesOf(custodyFacts).difference(shared)].sort()).toEqual(DAEMON_ONLY_TABLES);
    expect(shared.size).toBe(14);
    expect(
      [
        ...schemaDifferences(factsAbout(shared, brainFacts), factsAbout(shared, custodyFacts)),
      ].sort(),
    ).toEqual([
      'unexpected table doc_mapping: index idx_doc_mapping_content_hash (workspace_id BINARY ASC, content_hash BINARY ASC)',
      'unexpected table doc_mapping: index idx_doc_mapping_inode (workspace_id BINARY ASC, inode BINARY ASC)',
    ]);
  });

  test.each([
    [
      'a link record whose disk form or disk type they do not know',
      rejectsUnknownLinkForm,
      [false, false, false, false, true, true],
    ],
  ])('a new folder, an upgraded folder and a brain all refuse %s', (_, rejects, expected) => {
    expect([created, upgraded, brain].map(rejects)).toEqual([expected, expected, expected]);
  });

  test.each([
    [
      'a link fix with a target but no trigger, a trigger but no target, or a removal flag that is not 0 or 1',
      rejectsHalfALinkFix,
      [false, false, false, true, true, true],
    ],
    [
      'a link record that keeps only part of its stat identity',
      rejectsPartialLinkStat,
      [false, false, true, true, true],
    ],
    [
      'an owed end whose mode is neither abandon nor discard',
      rejectsUnknownEndMode,
      [false, false, true],
    ],
    [
      'a replace upload without its If-Match and a server upload without its plan',
      rejectsMalformedUpload,
      [false, true, true],
    ],
  ])('a new folder and an upgraded folder both refuse %s', (_, rejects, expected) => {
    expect([created, upgraded].map(rejects)).toEqual([expected, expected]);
  });
});
