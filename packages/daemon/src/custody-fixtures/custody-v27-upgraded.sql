CREATE TABLE replica (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     update_bytes BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO replica VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 4, X'0100FF27220A');
INSERT INTO replica VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 2, X'028000');
CREATE TABLE base_content (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     base_bytes   BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO base_content VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 4, X'2320506C616E0A0A4974277320227265616479222E0A');
INSERT INTO base_content VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 2, X'C39C626572626C69636B0A');
CREATE TABLE pending_op (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     op_id        TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     payload      BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id, op_id)
   );
INSERT INTO pending_op VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'op-a', 5, X'000102FDFEFF');
INSERT INTO pending_op VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'op-b', 6, X'2700270D0A');
CREATE TABLE echo_marker (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, doc_id, rel_path)
   );
INSERT INTO echo_marker VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', '1111111111111111111111111111111111111111111111111111111111111111', 4);
CREATE TABLE doc_mapping (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     inode        INTEGER,
     size         INTEGER,
     mtime_ms     INTEGER,
     content_hash TEXT,
     seq          INTEGER NOT NULL, remote_revision TEXT, rel_path_fold TEXT, file_identity TEXT, "executable" INTEGER NOT NULL DEFAULT false, "file_birth" TEXT,
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO doc_mapping VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', 9007199254740993, 23, 1790000150000.625, '1111111111111111111111111111111111111111111111111111111111111111', 4, 'ofs1.v4', 'notes/Plan.md', '16777233:9007199254740993', 0, '1790000140000000000');
INSERT INTO doc_mapping VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 'scripts/build.sh', 4107, 11, 1790000201013, '2222222222222222222222222222222222222222222222222222222222222222', 2, NULL, 'scripts/build.sh', '16777233:4107', 1, NULL);
CREATE TABLE notice (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT,
     actor        TEXT NOT NULL,
     reason       TEXT NOT NULL,
     detail       TEXT,
     created_seq  INTEGER
   );
INSERT INTO notice VALUES (41, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'folder-sync', 'conflict', 'kept both copies', 4);
CREATE TABLE conflict_record (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     reason       TEXT NOT NULL,
     base_text    TEXT NOT NULL,
     ours_text    TEXT NOT NULL,
     theirs_text  TEXT NOT NULL,
     created_seq  INTEGER
   , resolved_at INTEGER);
INSERT INTO conflict_record VALUES (7, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'conflict', 'a
', 'ours'' b
', 'theirs c
', 4, NULL);
CREATE TABLE quarantine (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     reason       TEXT NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO quarantine VALUES ('00000000-0000-4000-8000-0000000000aa', '00000006-0000-4000-8000-000000000000', 'page-not-utf8');
CREATE TABLE tombstone (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     created_seq  INTEGER NOT NULL
   , consumed_at INTEGER);
INSERT INTO tombstone VALUES (3, '00000000-0000-4000-8000-0000000000aa', '00000007-0000-4000-8000-000000000000', 'notes/gone.md', '7777777777777777777777777777777777777777777777777777777777777777', 3, NULL);
CREATE TABLE doc_status (
     workspace_id     TEXT NOT NULL,
     doc_id           TEXT NOT NULL,
     incident_id      TEXT NOT NULL,
     rel_path         TEXT NOT NULL,
     reason           TEXT NOT NULL,
     owner            TEXT NOT NULL,
     shape            TEXT,
     detail           TEXT,
     attempts         INTEGER NOT NULL,
     first_seen_ms    INTEGER NOT NULL,
     next_retry_at_ms INTEGER, "origin" TEXT,
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO doc_status VALUES ('00000000-0000-4000-8000-0000000000aa', '00000003-0000-4000-8000-000000000000', 'incident-user', 'notes/large.md', 'page-too-large', 'user', 'file', NULL, 1, 1790000202026, NULL, NULL);
INSERT INTO doc_status VALUES ('00000000-0000-4000-8000-0000000000aa', '00000004-0000-4000-8000-000000000000', 'incident-system', 'notes/slow.md', 'unreachable', 'system', NULL, 'timeout', 3, 1790000203039, 1790000204052, 'excluded-download');
CREATE TABLE incident_history (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id   TEXT NOT NULL,
     incident_id    TEXT NOT NULL,
     doc_id         TEXT NOT NULL,
     rel_path       TEXT NOT NULL,
     reason         TEXT NOT NULL,
     owner          TEXT NOT NULL,
     outcome        TEXT NOT NULL,
     first_seen_ms  INTEGER NOT NULL,
     resolved_at_ms INTEGER NOT NULL
   );
INSERT INTO incident_history VALUES (12, '00000000-0000-4000-8000-0000000000aa', 'incident-old', '00000005-0000-4000-8000-000000000000', 'notes/old.md', 'permission', 'user', 'cleared', 1790000205065, 1790000206078);
CREATE TABLE asset_custody (
     workspace_id  TEXT NOT NULL,
     asset_id      TEXT NOT NULL,
     rel_path      TEXT NOT NULL,
     rel_path_fold TEXT NOT NULL,
     sha256        TEXT NOT NULL,
     byte_length   INTEGER NOT NULL,
     inode         INTEGER,
     size          INTEGER,
     mtime_ms      INTEGER,
     seq           INTEGER NOT NULL, etag TEXT, "cloud_path" TEXT,
     PRIMARY KEY (workspace_id, asset_id),
     CHECK ((inode IS NULL) = (size IS NULL) AND (size IS NULL) = (mtime_ms IS NULL))
   );
INSERT INTO asset_custody VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-1', 'img/Photo.png', 'img/Photo.png', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 2048, 9007199254740995, 2048, 1790000208104, 3, '"etag-1"', 'img/Photo.png');
INSERT INTO asset_custody VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-2', 'img/icon.png', 'img/icon.png', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 64, NULL, NULL, NULL, 1, NULL, '');
CREATE TABLE asset_alias (
     workspace_id  TEXT NOT NULL,
     rel_path_fold TEXT NOT NULL,
     rel_path      TEXT NOT NULL,
     asset_id      TEXT NOT NULL,
     sha256        TEXT NOT NULL,
     inode         INTEGER NOT NULL,
     size          INTEGER NOT NULL,
     mtime_ms      INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, rel_path_fold)
   );
INSERT INTO asset_alias VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/copy.png', 'img/copy.png', 'asset-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 5001, 2048, 1790000209117);
CREATE TABLE asset_hold (
     workspace_id  TEXT NOT NULL,
     subject       TEXT NOT NULL,
     rel_path      TEXT NOT NULL,
     reason        TEXT NOT NULL,
     fingerprint   TEXT NOT NULL,
     first_seen_ms INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, subject)
   );
INSERT INTO asset_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'path:video/big.mov', 'video/big.mov', 'too-large', '{"kind":"stat","hints":{"ino":"5002","size":999,"mtimeMs":1790000150001.5}}', 1790000210130);
INSERT INTO asset_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset:asset-2', 'img/icon.png', 'cloud-copy-damaged', '{"kind":"record","sha256":"b"}', 1790000211143);
CREATE TABLE asset_divergence (
     workspace_id     TEXT NOT NULL,
     asset_id         TEXT NOT NULL,
     local_sha256     TEXT NOT NULL,
     sibling_rel_path TEXT NOT NULL,
     cloud_sha256     TEXT NOT NULL,
     cause            TEXT NOT NULL,
     created_ms       INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, asset_id, local_sha256)
   );
INSERT INTO asset_divergence VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-1', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'img/Photo.png.sync-conflict-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'materialize-occupied', 1790000212156);
CREATE TABLE recovery_version (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id TEXT NOT NULL,
     rel_path TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     bytes BLOB NOT NULL,
     reason TEXT NOT NULL,
     observed_at INTEGER NOT NULL,
     UNIQUE(workspace_id, doc_id, rel_path, content_hash, reason)
   );
INSERT INTO recovery_version VALUES (9, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', '9999999999999999999999999999999999999999999999999999999999999999', X'FF002701', 'checkpoint:cp-1:disk', 1790000207091);
CREATE TABLE asset_upload (
     workspace_id     TEXT NOT NULL,
     rel_path_fold    TEXT NOT NULL,
     rel_path         TEXT NOT NULL,
     cloud_name       TEXT NOT NULL,
     replace_asset_id TEXT,
     if_match         TEXT,
     supersedes       TEXT,
     idempotency_key  TEXT NOT NULL,
     upload_id        TEXT,
     mode             TEXT,
     part_size        INTEGER,
     part_count       INTEGER,
     part_sha256s     TEXT NOT NULL,
     sha256           TEXT NOT NULL,
     inode            INTEGER NOT NULL,
     size             INTEGER NOT NULL,
     mtime_ms         INTEGER NOT NULL,
     created_ms       INTEGER NOT NULL, owner TEXT,
     PRIMARY KEY (workspace_id, rel_path_fold),
     CHECK ((replace_asset_id IS NULL) = (if_match IS NULL)),
     CHECK (replace_asset_id IS NULL OR supersedes IS NULL),
     CHECK ((upload_id IS NULL) = (mode IS NULL) AND (mode IS NULL) = (part_size IS NULL)
       AND (part_size IS NULL) = (part_count IS NULL))
   );
INSERT INTO asset_upload VALUES ('00000000-0000-4000-8000-0000000000aa', 'video/clip.mov', 'video/clip.mov', 'clip.mov', NULL, NULL, NULL, 'upload-key-1', 'upload-1', 'parts', 8388608, 3, '{"1":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 5003, 20971520, 1790000150002.25, 1790000213169, 'principal-1');
INSERT INTO asset_upload VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/Photo.png', 'img/Photo.png', 'Photo.png', 'asset-1', '"etag-1"', NULL, 'upload-key-2', NULL, NULL, NULL, NULL, '{}', 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 5004, 2050, 1790000214182, 1790000215195, NULL);
CREATE TABLE asset_link (
     workspace_id  TEXT NOT NULL,
     rel_path_fold TEXT NOT NULL,
     rel_path      TEXT NOT NULL,
     doc_name      TEXT NOT NULL,
     created_ms    INTEGER NOT NULL,
     local_fold    TEXT NOT NULL,
     local_path    TEXT NOT NULL,
     local_inode   INTEGER,
     local_size    INTEGER,
     local_mtime_ms INTEGER,
     sha256        TEXT NOT NULL,
     fix_to        TEXT,
     fix_trigger   TEXT,
     removing      INTEGER NOT NULL DEFAULT 0 CHECK (removing IN (0, 1)), page_id TEXT, not_linked_since_ms INTEGER,
     PRIMARY KEY (workspace_id, rel_path_fold, doc_name),
     CHECK ((fix_to IS NULL) = (fix_trigger IS NULL)),
     CHECK ((local_inode IS NULL) = (local_size IS NULL)
       AND (local_size IS NULL) = (local_mtime_ms IS NULL))
   );
INSERT INTO asset_link VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/Photo.png', 'img/Photo.png', 'notes/Plan', 1790000216208, 'img/Photo.png', 'img/Photo.png', 9007199254740995, 2048, 1790000150003.75, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'img/Photo 2.png', 'naming', 1, '00000001-0000-4000-8000-000000000000', 1790000217221);
INSERT INTO asset_link VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/icon.png', 'img/icon.png', 'notes/Plan', 1790000218234, 'img/icon.png', 'img/icon.png', NULL, NULL, NULL, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', NULL, NULL, 0, NULL, NULL);
CREATE TABLE asset_drain_mark (
     workspace_id  TEXT NOT NULL,
     rel_path_fold TEXT NOT NULL,
     rel_path      TEXT NOT NULL,
     inode         INTEGER NOT NULL,
     size          INTEGER NOT NULL,
     mtime_ms      INTEGER NOT NULL,
     marked_ms     INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, rel_path_fold)
   );
INSERT INTO asset_drain_mark VALUES ('00000000-0000-4000-8000-0000000000aa', 'data/log.csv', 'data/log.csv', 5005, 10, 1790000219247, 1790000220260);
CREATE TABLE asset_owed_end (
     workspace_id TEXT NOT NULL,
     upload_id    TEXT NOT NULL,
     owner        TEXT NOT NULL,
     mode         TEXT NOT NULL CHECK (mode IN ('abandon', 'discard')),
     recorded_ms  INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, upload_id)
   );
INSERT INTO asset_owed_end VALUES ('00000000-0000-4000-8000-0000000000aa', 'upload-0', 'principal-1', 'discard', 1790000221273);
CREATE TABLE asset_upload_limits (
     workspace_id         TEXT NOT NULL PRIMARY KEY,
     max_size             INTEGER NOT NULL,
     single_part_max_size INTEGER NOT NULL,
     part_size            INTEGER NOT NULL,
     max_concurrent_parts INTEGER NOT NULL
   );
INSERT INTO asset_upload_limits VALUES ('00000000-0000-4000-8000-0000000000aa', 104857600, 8388608, 8388608, 4);
CREATE TABLE staging_copy (
     workspace_id TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     run_id       TEXT NOT NULL,
     inode        INTEGER,
     recorded_ms  INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, rel_path)
   );
INSERT INTO staging_copy VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/.Photo.png.part', 'run-1', 5006, 1790000222286);
CREATE TABLE binding_git_policy (
     workspace_id TEXT PRIMARY KEY,
     policy_json  TEXT NOT NULL,
     revision     INTEGER NOT NULL CHECK (revision >= 1),
     updated_ms   INTEGER NOT NULL
   );
INSERT INTO binding_git_policy VALUES ('00000000-0000-4000-8000-0000000000aa', '{"version":1,"branches":["main"]}', 2, 1790000228364);
CREATE TABLE "page_demotion" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "created_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path_fold")
);
INSERT INTO page_demotion VALUES ('00000000-0000-4000-8000-0000000000aa', 'data/table.txt', 'data/table.txt', 1790000223299);
CREATE TABLE binding_safety (
     workspace_id      TEXT PRIMARY KEY,
     schema_version    INTEGER NOT NULL,
     binding_id        TEXT NOT NULL,
     server_url        TEXT,
     principal_id      TEXT,
     root_path         TEXT,
     root_identity     TEXT,
     coverage_revision INTEGER NOT NULL DEFAULT 0,
     generation        INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
     rescan_required   INTEGER NOT NULL DEFAULT 0 CHECK (rescan_required IN (0, 1)),
     created_ms        INTEGER NOT NULL,
     updated_ms        INTEGER NOT NULL
   , replacement_restore INTEGER NOT NULL DEFAULT 0);
INSERT INTO binding_safety VALUES ('00000000-0000-4000-8000-0000000000aa', 1, '66666666-6666-4666-8666-666666666666', 'https://cloud.example.test/acme/handbook', 'principal-1', '/folders/handbook', '{"dev":"16777233","ino":"77"}', 2, 5, 1, 1790000224312, 1790000225325, 1);
CREATE TABLE binding_safety_hold (
     workspace_id  TEXT NOT NULL,
     kind          TEXT NOT NULL,
     detail        TEXT NOT NULL,
     since_ms      INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, kind)
   );
INSERT INTO binding_safety_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'binding-disabled', '{"cause":"person"}', 1790000226338);
INSERT INTO binding_safety_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'bulk-review-required', '{"review":"review-1"}', 1790000227351);
CREATE TABLE binding_review (
     workspace_id    TEXT NOT NULL,
     revision        TEXT NOT NULL,
     review_id       TEXT NOT NULL,
     sequence        INTEGER NOT NULL CHECK (sequence >= 0),
     policy_version  INTEGER NOT NULL,
     snapshot        TEXT NOT NULL,
     created_ms      INTEGER NOT NULL,
     is_current      INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1)),
     PRIMARY KEY (workspace_id, revision)
   );
INSERT INTO binding_review VALUES ('00000000-0000-4000-8000-0000000000aa', 'rev-1', 'review-0', 1, 1, '{"items":[]}', 1790000229377, 0);
INSERT INTO binding_review VALUES ('00000000-0000-4000-8000-0000000000aa', 'rev-2', 'review-1', 2, 1, '{"items":[{"path":"notes/1.md"}]}', 1790000230390, 1);
CREATE TABLE binding_review_state (
     workspace_id          TEXT PRIMARY KEY,
     next_sequence         INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
     inventory_established INTEGER NOT NULL DEFAULT 0 CHECK (inventory_established IN (0, 1)),
     kept_paused_revision  TEXT,
     kept_paused_ms        INTEGER,
     updated_ms            INTEGER NOT NULL
   );
INSERT INTO binding_review_state VALUES ('00000000-0000-4000-8000-0000000000aa', 3, 1, 'rev-2', 1790000231403, 1790000232416);
CREATE TABLE binding_unacked_push (
     workspace_id  TEXT NOT NULL,
     doc_id        TEXT NOT NULL,
     fenced        INTEGER NOT NULL DEFAULT 0 CHECK (fenced IN (0, 1)),
     PRIMARY KEY (workspace_id, doc_id)
   );
INSERT INTO binding_unacked_push VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 1);
INSERT INTO binding_unacked_push VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 0);
CREATE TABLE folder_sync_binding (
     workspace_id       TEXT PRIMARY KEY,
     client_binding_id  TEXT NOT NULL,
     binding_id         TEXT,
     incarnation_id     TEXT,
     replaces           TEXT,
     updated_ms         INTEGER NOT NULL
   );
INSERT INTO folder_sync_binding VALUES ('00000000-0000-4000-8000-0000000000aa', 'ok-daemon-44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', NULL, 1790000102018);
CREATE TABLE folder_sync_batch (
     workspace_id       TEXT NOT NULL,
     batch_key          TEXT NOT NULL,
     origin             TEXT NOT NULL CHECK (origin IN ('approved', 'automatic')),
     review_id          TEXT NOT NULL,
     review_revision    INTEGER NOT NULL,
     safety_generation  INTEGER NOT NULL,
     policy_version     INTEGER NOT NULL,
     idempotency_key    TEXT NOT NULL,
     binding_id         TEXT NOT NULL,
     incarnation_id     TEXT NOT NULL,
     manifest_hash      TEXT NOT NULL,
     operation_count    INTEGER NOT NULL CHECK (operation_count > 0),
     batch_id           TEXT,
     sequence           INTEGER,
     state              TEXT NOT NULL
                        CHECK (state IN ('intent', 'open', 'terminal', 'acknowledged')),
     interrupted        INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
     summary_digest     TEXT,
     created_ms         INTEGER NOT NULL,
     updated_ms         INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, batch_key)
   );
INSERT INTO folder_sync_batch VALUES ('00000000-0000-4000-8000-0000000000aa', '55555555-5555-4555-8555-555555555555', 'approved', 'review-1', 3, 7, 1, 'ok-batch-55555555-5555-4555-8555-555555555555', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 3, '33333333-3333-4333-8333-333333333333', 1, 'open', 0, NULL, 1790000103027, 1790000104036);
CREATE TABLE folder_sync_operation (
     workspace_id       TEXT NOT NULL,
     batch_key          TEXT NOT NULL,
     position           INTEGER NOT NULL,
     operation_id       TEXT NOT NULL,
     kind               TEXT NOT NULL,
     descriptor         TEXT NOT NULL,
     operation_hash     TEXT NOT NULL,
     source_path        TEXT,
     remote             TEXT NOT NULL DEFAULT 'unsent'
                        CHECK (remote IN ('unsent', 'sent', 'applied', 'refused')),
     attempted          INTEGER NOT NULL DEFAULT 0 CHECK (attempted IN (0, 1)),
     receipt            TEXT,
     refusal_reason     TEXT,
     upload_id          TEXT,
     upload_parts       INTEGER,
     local_phase        TEXT NOT NULL DEFAULT 'pending'
                        CHECK (local_phase IN ('pending', 'done', 'retained', 'not-required')),
     updated_ms         INTEGER NOT NULL, upload_etag TEXT,
     PRIMARY KEY (workspace_id, batch_key, position)
   );
INSERT INTO folder_sync_operation VALUES ('00000000-0000-4000-8000-0000000000aa', '55555555-5555-4555-8555-555555555555', 0, 'op-1', 'document-delete', '{"kind":"document-delete","operationId":"op-1","dependsOn":[],"guards":[],"path":"notes/1.md","item":{"resource":{"kind":"document","itemId":"00000001-0000-4000-8000-000000000000"},"expected":{"kind":"snapshot","version":"ofs1.v1"}}}', 'sha256:1111111111111111111111111111111111111111111111111111111111111111', NULL, 'applied', 1, '{"item":{"kind":"document","itemId":"00000001-0000-4000-8000-000000000000"},"result":{"state":"tombstone","path":"notes/1.md","version":"ofs1.t1"},"produced":[],"commitId":"commit-1"}', NULL, NULL, NULL, 'pending', 1790000106054, NULL);
INSERT INTO folder_sync_operation VALUES ('00000000-0000-4000-8000-0000000000aa', '55555555-5555-4555-8555-555555555555', 1, 'op-2', 'document-delete', '{"kind":"document-delete","operationId":"op-2","dependsOn":[],"guards":[],"path":"notes/2.md","item":{"resource":{"kind":"document","itemId":"00000002-0000-4000-8000-000000000000"},"expected":{"kind":"snapshot","version":"ofs1.v2"}}}', 'sha256:2222222222222222222222222222222222222222222222222222222222222222', 'notes/old-2.md', 'sent', 1, NULL, NULL, NULL, NULL, 'pending', 1790000107063, NULL);
INSERT INTO folder_sync_operation VALUES ('00000000-0000-4000-8000-0000000000aa', '55555555-5555-4555-8555-555555555555', 2, 'op-3', 'document-delete', '{"kind":"document-delete","operationId":"op-3","dependsOn":[],"guards":[],"path":"notes/3.md","item":{"resource":{"kind":"document","itemId":"00000003-0000-4000-8000-000000000000"},"expected":{"kind":"snapshot","version":"ofs1.v3"}}}', 'sha256:3333333333333333333333333333333333333333333333333333333333333333', NULL, 'unsent', 0, NULL, NULL, 'upload-2', 4, 'pending', 1790000103027, '"etag-parts-4"');
CREATE TABLE binding_staged_choice (
     workspace_id       TEXT NOT NULL,
     conflict_id        TEXT NOT NULL,
     doc_id             TEXT NOT NULL,
     rel_path           TEXT NOT NULL,
     conflict_revision  TEXT NOT NULL,
     strategy           TEXT NOT NULL CHECK (strategy IN ('mine', 'cloud', 'both', 'content')),
     local_presence     TEXT NOT NULL,
     cloud_guard        TEXT NOT NULL,
     cloud_digest       TEXT,
     manual_content     TEXT,
     manual_digest      TEXT,
     copy_path          TEXT,
     copy_guard         TEXT,
     staged_ms          INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, conflict_id)
   );
INSERT INTO binding_staged_choice VALUES ('00000000-0000-4000-8000-0000000000aa', 'conflict-1', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', 'cr-1', 'both', '{"kind":"present"}', '{"kind":"present"}', '3333333333333333333333333333333333333333333333333333333333333333', NULL, NULL, 'notes/Plan copy.md', '{"kind":"absent"}', 1790000233429);
CREATE TABLE binding_local_step (
     workspace_id       TEXT NOT NULL,
     review_id          TEXT NOT NULL,
     step_id            TEXT NOT NULL,
     position           INTEGER NOT NULL,
     conflict_id        TEXT NOT NULL,
     kind               TEXT NOT NULL CHECK (kind IN ('effect', 'complete')),
     descriptor         TEXT NOT NULL,
     phase              TEXT NOT NULL
                        CHECK (phase IN ('pending', 'witnessed', 'landed', 'done', 'refused', 'interrupted')),
     witness            TEXT,
     reason             TEXT,
     updated_ms         INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, review_id, step_id)
   );
INSERT INTO binding_local_step VALUES ('00000000-0000-4000-8000-0000000000aa', 'review-1', 'step-1', 0, 'conflict-1', 'effect', '{"write":"notes/Plan copy.md"}', 'witnessed', '{"sha256":"3"}', NULL, 1790000234442);
CREATE TABLE "recovery_episode" (
  "incident_id" TEXT PRIMARY KEY NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "account_id" TEXT,
  "binding_id" TEXT,
  "evidence" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "trigger" TEXT,
  "lifecycle" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL,
  "started_at_ms" INTEGER NOT NULL,
  "deadline_at_ms" INTEGER NOT NULL,
  "next_due_at_ms" INTEGER,
  "replacement_id" TEXT,
  "outcome" TEXT,
  "checkpoint_refs" TEXT NOT NULL,
  CONSTRAINT "recovery_attempts_nonnegative" CHECK ("recovery_episode"."attempts" >= 0),
  CONSTRAINT "recovery_origin" CHECK ("recovery_episode"."origin" IN ('original', 'observed-system', 'observed-user', 'legacy-system', 'legacy-user', 'legacy-unknown')),
  CONSTRAINT "recovery_lifecycle" CHECK ("recovery_episode"."lifecycle" IN ('scheduled', 'running', 'exhausted', 'blocked', 'completed')),
  CONSTRAINT "recovery_unknown_held" CHECK ("recovery_episode"."origin" != 'legacy-unknown' OR ("recovery_episode"."lifecycle" IN ('blocked', 'completed') AND "recovery_episode"."next_due_at_ms" IS NULL))
);
INSERT INTO recovery_episode VALUES ('incident-system', '00000000-0000-4000-8000-0000000000aa', '00000004-0000-4000-8000-000000000000', 'principal-1', '/state/daemon/handbook', '{"local":{"kind":"absent"},"cloudRevision":"ofs1.v2","cloudIdentity":null,"prerequisiteGeneration":null,"build":null}', 'observed-system', 'download', 'scheduled', 'ordinary', 3, 1790000235455, 1790000236468, 1790000237481, NULL, NULL, '["cp-1"]');
INSERT INTO recovery_episode VALUES ('incident-done', '00000000-0000-4000-8000-0000000000aa', '00000005-0000-4000-8000-000000000000', NULL, NULL, '{"local":{"kind":"unknown"},"cloudRevision":null,"cloudIdentity":null,"prerequisiteGeneration":null,"build":null}', 'legacy-unknown', NULL, 'completed', 'settlement', 0, 1790000238494, 1790000239507, NULL, NULL, 'cleared', '[]');
CREATE TABLE "recovery_operation" (
  "operation_id" TEXT PRIMARY KEY NOT NULL,
  "incident_id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "account_id" TEXT NOT NULL,
  "binding_id" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "started_at_ms" INTEGER NOT NULL,
  "completed_at_ms" INTEGER,
  "outcome" TEXT,
  CONSTRAINT "recovery_operation_completion" CHECK (("recovery_operation"."completed_at_ms" IS NULL) = ("recovery_operation"."outcome" IS NULL))
);
INSERT INTO recovery_operation VALUES ('recovery-op-1', 'incident-system', '00000000-0000-4000-8000-0000000000aa', '00000004-0000-4000-8000-000000000000', 'principal-1', '/state/daemon/handbook', 'retry', 1790000240520, NULL, NULL);
INSERT INTO recovery_operation VALUES ('recovery-op-0', 'incident-done', '00000000-0000-4000-8000-0000000000aa', '00000005-0000-4000-8000-000000000000', 'principal-1', '/state/daemon/handbook', 'original', 1790000241533, 1790000242546, 'applied');
CREATE TABLE "symlink_custody" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "target" TEXT NOT NULL,
  "disk_target" TEXT NOT NULL,
  "disk_form" TEXT NOT NULL,
  "disk_type" TEXT,
  "inode" INTEGER,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path_fold"),
  CONSTRAINT "symlink_custody_disk_form" CHECK ("symlink_custody"."disk_form" IN ('symlink', 'junction', 'managed-copy')),
  CONSTRAINT "symlink_custody_disk_type" CHECK ("symlink_custody"."disk_type" IS NULL OR "symlink_custody"."disk_type" IN ('dir', 'file'))
);
INSERT INTO symlink_custody VALUES ('00000000-0000-4000-8000-0000000000aa', 'docs/latest', 'docs/latest', '../notes', '../notes', 'symlink', 'dir', 5007, 2);
CREATE INDEX idx_doc_mapping_path ON doc_mapping (workspace_id, rel_path);
CREATE INDEX idx_doc_mapping_path_fold ON doc_mapping (workspace_id, rel_path_fold);
CREATE INDEX idx_asset_custody_fold ON asset_custody (workspace_id, rel_path_fold);
CREATE INDEX idx_asset_custody_inode ON asset_custody (workspace_id, inode);
CREATE INDEX idx_asset_custody_sha256 ON asset_custody (workspace_id, sha256);
CREATE INDEX idx_doc_mapping_inode ON doc_mapping (workspace_id, inode);
CREATE INDEX idx_doc_mapping_content_hash ON doc_mapping (workspace_id, content_hash);
CREATE UNIQUE INDEX idx_binding_review_current
       ON binding_review (workspace_id) WHERE is_current = 1;
CREATE INDEX idx_folder_sync_operation_upload
       ON folder_sync_operation (workspace_id, upload_id);
CREATE UNIQUE INDEX "idx_recovery_active_subject" ON "recovery_episode" ("workspace_id", "doc_id") WHERE "recovery_episode"."lifecycle" != 'completed';
CREATE INDEX "idx_recovery_operation_episode" ON "recovery_operation" ("incident_id");
CREATE INDEX "idx_base_content_seq" ON "base_content" ("workspace_id", "doc_id", "seq");
PRAGMA user_version = 27;
