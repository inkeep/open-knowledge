CREATE TABLE "asset_alias" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "asset_id" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "inode" INTEGER NOT NULL,
  "size" INTEGER NOT NULL,
  "mtime_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path_fold")
);
INSERT INTO asset_alias VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/copy.png', 'img/copy.png', 'asset-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 5001, 2048, 1790000209117);
CREATE TABLE "asset_custody" (
  "workspace_id" TEXT NOT NULL,
  "asset_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "byte_length" INTEGER NOT NULL,
  "inode" INTEGER,
  "size" INTEGER,
  "mtime_ms" INTEGER,
  "seq" INTEGER NOT NULL,
  "etag" TEXT,
  "cloud_path" TEXT,
  PRIMARY KEY ("workspace_id", "asset_id"),
  CONSTRAINT "asset_custody_hints_together" CHECK (("asset_custody"."inode" IS NULL) = ("asset_custody"."size" IS NULL) AND ("asset_custody"."size" IS NULL) = ("asset_custody"."mtime_ms" IS NULL))
);
INSERT INTO asset_custody VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-1', 'img/Photo.png', 'img/Photo.png', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 2048, 9007199254740995, 2048, 1790000208104, 3, '"etag-1"', 'img/Photo.png');
INSERT INTO asset_custody VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-2', 'img/icon.png', 'img/icon.png', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 64, NULL, NULL, NULL, 1, NULL, '');
CREATE TABLE "asset_divergence" (
  "workspace_id" TEXT NOT NULL,
  "asset_id" TEXT NOT NULL,
  "local_sha256" TEXT NOT NULL,
  "sibling_rel_path" TEXT NOT NULL,
  "cloud_sha256" TEXT NOT NULL,
  "cause" TEXT NOT NULL,
  "created_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "asset_id", "local_sha256")
);
INSERT INTO asset_divergence VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset-1', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'img/Photo.png.sync-conflict-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'materialize-occupied', 1790000212156);
CREATE TABLE "asset_drain_mark" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "inode" INTEGER NOT NULL,
  "size" INTEGER NOT NULL,
  "mtime_ms" INTEGER NOT NULL,
  "marked_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path_fold")
);
INSERT INTO asset_drain_mark VALUES ('00000000-0000-4000-8000-0000000000aa', 'data/log.csv', 'data/log.csv', 5005, 10, 1790000219247, 1790000220260);
CREATE TABLE "asset_hold" (
  "workspace_id" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "first_seen_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "subject")
);
INSERT INTO asset_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'path:video/big.mov', 'video/big.mov', 'too-large', '{"kind":"stat","hints":{"ino":"5002","size":999,"mtimeMs":1790000150001.5}}', 1790000210130);
INSERT INTO asset_hold VALUES ('00000000-0000-4000-8000-0000000000aa', 'asset:asset-2', 'img/icon.png', 'cloud-copy-damaged', '{"kind":"record","sha256":"b"}', 1790000211143);
CREATE TABLE "asset_link" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "doc_name" TEXT NOT NULL,
  "created_ms" INTEGER NOT NULL,
  "local_fold" TEXT NOT NULL,
  "local_path" TEXT NOT NULL,
  "local_inode" INTEGER,
  "local_size" INTEGER,
  "local_mtime_ms" INTEGER,
  "sha256" TEXT NOT NULL,
  "fix_to" TEXT,
  "fix_trigger" TEXT,
  "removing" INTEGER NOT NULL DEFAULT 0,
  "page_id" TEXT,
  "not_linked_since_ms" INTEGER,
  PRIMARY KEY ("workspace_id", "rel_path_fold", "doc_name"),
  CONSTRAINT "asset_link_removing_flag" CHECK ("asset_link"."removing" IN (0, 1)),
  CONSTRAINT "asset_link_fix_pair" CHECK (("asset_link"."fix_to" IS NULL) = ("asset_link"."fix_trigger" IS NULL)),
  CONSTRAINT "asset_link_local_hints_together" CHECK (("asset_link"."local_inode" IS NULL) = ("asset_link"."local_size" IS NULL) AND ("asset_link"."local_size" IS NULL) = ("asset_link"."local_mtime_ms" IS NULL))
);
INSERT INTO asset_link VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/Photo.png', 'img/Photo.png', 'notes/Plan', 1790000216208, 'img/Photo.png', 'img/Photo.png', 9007199254740995, 2048, 1790000150003.75, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'img/Photo 2.png', 'naming', 1, '00000001-0000-4000-8000-000000000000', 1790000217221);
INSERT INTO asset_link VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/icon.png', 'img/icon.png', 'notes/Plan', 1790000218234, 'img/icon.png', 'img/icon.png', NULL, NULL, NULL, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', NULL, NULL, 0, NULL, NULL);
CREATE TABLE "asset_owed_end" (
  "workspace_id" TEXT NOT NULL,
  "upload_id" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "recorded_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "upload_id"),
  CONSTRAINT "asset_owed_end_mode" CHECK ("asset_owed_end"."mode" IN ('abandon', 'discard'))
);
INSERT INTO asset_owed_end VALUES ('00000000-0000-4000-8000-0000000000aa', 'upload-0', 'principal-1', 'discard', 1790000221273);
CREATE TABLE "asset_upload" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "cloud_name" TEXT NOT NULL,
  "replace_asset_id" TEXT,
  "if_match" TEXT,
  "supersedes" TEXT,
  "idempotency_key" TEXT NOT NULL,
  "upload_id" TEXT,
  "mode" TEXT,
  "part_size" INTEGER,
  "part_count" INTEGER,
  "part_sha256s" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "inode" INTEGER NOT NULL,
  "size" INTEGER NOT NULL,
  "mtime_ms" INTEGER NOT NULL,
  "created_ms" INTEGER NOT NULL,
  "owner" TEXT,
  PRIMARY KEY ("workspace_id", "rel_path_fold"),
  CONSTRAINT "asset_upload_replace_pair" CHECK (("asset_upload"."replace_asset_id" IS NULL) = ("asset_upload"."if_match" IS NULL)),
  CONSTRAINT "asset_upload_replace_or_supersede" CHECK ("asset_upload"."replace_asset_id" IS NULL OR "asset_upload"."supersedes" IS NULL),
  CONSTRAINT "asset_upload_multipart_together" CHECK (("asset_upload"."upload_id" IS NULL) = ("asset_upload"."mode" IS NULL) AND ("asset_upload"."mode" IS NULL) = ("asset_upload"."part_size" IS NULL) AND ("asset_upload"."part_size" IS NULL) = ("asset_upload"."part_count" IS NULL))
);
INSERT INTO asset_upload VALUES ('00000000-0000-4000-8000-0000000000aa', 'video/clip.mov', 'video/clip.mov', 'clip.mov', NULL, NULL, NULL, 'upload-key-1', 'upload-1', 'parts', 8388608, 3, '{"1":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 5003, 20971520, 1790000150002.25, 1790000213169, 'principal-1');
INSERT INTO asset_upload VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/Photo.png', 'img/Photo.png', 'Photo.png', 'asset-1', '"etag-1"', NULL, 'upload-key-2', NULL, NULL, NULL, NULL, '{}', 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 5004, 2050, 1790000214182, 1790000215195, NULL);
CREATE TABLE "asset_upload_limits" (
  "workspace_id" TEXT PRIMARY KEY NOT NULL,
  "max_size" INTEGER NOT NULL,
  "single_part_max_size" INTEGER NOT NULL,
  "part_size" INTEGER NOT NULL,
  "max_concurrent_parts" INTEGER NOT NULL
);
INSERT INTO asset_upload_limits VALUES ('00000000-0000-4000-8000-0000000000aa', 104857600, 8388608, 8388608, 4);
CREATE TABLE "base_content" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "base_bytes" BLOB NOT NULL,
  PRIMARY KEY ("workspace_id", "doc_id")
);
INSERT INTO base_content VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 4, X'2320506C616E0A0A4974277320227265616479222E0A');
INSERT INTO base_content VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 2, X'C39C626572626C69636B0A');
CREATE TABLE "conflict_record" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "base_text" TEXT NOT NULL,
  "ours_text" TEXT NOT NULL,
  "theirs_text" TEXT NOT NULL,
  "created_seq" INTEGER,
  "resolved_at" INTEGER
);
INSERT INTO conflict_record VALUES (7, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'conflict', 'a
', 'ours'' b
', 'theirs c
', 4, NULL);
CREATE TABLE "doc_mapping" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "inode" INTEGER,
  "size" INTEGER,
  "mtime_ms" INTEGER,
  "content_hash" TEXT,
  "remote_revision" TEXT,
  "seq" INTEGER NOT NULL,
  "file_identity" TEXT,
  "rel_path_fold" TEXT,
  PRIMARY KEY ("workspace_id", "doc_id")
);
INSERT INTO doc_mapping VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', 9007199254740993, 23, 1790000150000.625, '1111111111111111111111111111111111111111111111111111111111111111', 'ofs1.v4', 4, '16777233:9007199254740993', 'notes/Plan.md');
INSERT INTO doc_mapping VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 'scripts/build.sh', 4107, 11, 1790000201013, '2222222222222222222222222222222222222222222222222222222222222222', NULL, 2, '16777233:4107', 'scripts/build.sh');
CREATE TABLE "doc_status" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "incident_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "shape" TEXT,
  "detail" TEXT,
  "attempts" INTEGER NOT NULL,
  "first_seen_ms" INTEGER NOT NULL,
  "next_retry_at_ms" INTEGER,
  "origin" TEXT,
  PRIMARY KEY ("workspace_id", "doc_id")
);
INSERT INTO doc_status VALUES ('00000000-0000-4000-8000-0000000000aa', '00000003-0000-4000-8000-000000000000', 'incident-user', 'notes/large.md', 'page-too-large', 'user', 'file', NULL, 1, 1790000202026, NULL, NULL);
INSERT INTO doc_status VALUES ('00000000-0000-4000-8000-0000000000aa', '00000004-0000-4000-8000-000000000000', 'incident-system', 'notes/slow.md', 'unreachable', 'system', NULL, 'timeout', 3, 1790000203039, 1790000204052, 'excluded-download');
CREATE TABLE "echo_marker" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "doc_id", "rel_path")
);
INSERT INTO echo_marker VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', '1111111111111111111111111111111111111111111111111111111111111111', 4);
CREATE TABLE "incident_history" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "workspace_id" TEXT NOT NULL,
  "incident_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "first_seen_ms" INTEGER NOT NULL,
  "resolved_at_ms" INTEGER NOT NULL
);
INSERT INTO incident_history VALUES (12, '00000000-0000-4000-8000-0000000000aa', 'incident-old', '00000005-0000-4000-8000-000000000000', 'notes/old.md', 'permission', 'user', 'cleared', 1790000205065, 1790000206078);
CREATE TABLE "notice" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT,
  "actor" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "detail" TEXT,
  "created_seq" INTEGER
);
INSERT INTO notice VALUES (41, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'folder-sync', 'conflict', 'kept both copies', 4);
CREATE TABLE "page_demotion" (
  "workspace_id" TEXT NOT NULL,
  "rel_path_fold" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "created_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path_fold")
);
INSERT INTO page_demotion VALUES ('00000000-0000-4000-8000-0000000000aa', 'data/table.txt', 'data/table.txt', 1790000223299);
CREATE TABLE "pending_op" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "op_id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "payload" BLOB NOT NULL,
  PRIMARY KEY ("workspace_id", "doc_id", "op_id")
);
INSERT INTO pending_op VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'op-a', 5, X'000102FDFEFF');
INSERT INTO pending_op VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'op-b', 6, X'2700270D0A');
CREATE TABLE "quarantine" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  PRIMARY KEY ("workspace_id", "doc_id")
);
INSERT INTO quarantine VALUES ('00000000-0000-4000-8000-0000000000aa', '00000006-0000-4000-8000-000000000000', 'page-not-utf8');
CREATE TABLE "recovery_version" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "bytes" BLOB NOT NULL,
  "reason" TEXT NOT NULL,
  "observed_at" INTEGER NOT NULL,
  UNIQUE ("workspace_id", "doc_id", "rel_path", "content_hash", "reason")
);
INSERT INTO recovery_version VALUES (9, '00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 'notes/Plan.md', '9999999999999999999999999999999999999999999999999999999999999999', X'FF002701', 'checkpoint:cp-1:disk', 1790000207091);
CREATE TABLE "replica" (
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "update_bytes" BLOB NOT NULL,
  PRIMARY KEY ("workspace_id", "doc_id")
);
INSERT INTO replica VALUES ('00000000-0000-4000-8000-0000000000aa', '00000001-0000-4000-8000-000000000000', 4, X'0100FF27220A');
INSERT INTO replica VALUES ('00000000-0000-4000-8000-0000000000aa', '00000002-0000-4000-8000-000000000000', 2, X'028000');
CREATE TABLE "staging_copy" (
  "workspace_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "run_id" TEXT NOT NULL,
  "inode" INTEGER,
  "recorded_ms" INTEGER NOT NULL,
  PRIMARY KEY ("workspace_id", "rel_path")
);
INSERT INTO staging_copy VALUES ('00000000-0000-4000-8000-0000000000aa', 'img/.Photo.png.part', 'run-1', 5006, 1790000222286);
CREATE TABLE "tombstone" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "workspace_id" TEXT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "rel_path" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "created_seq" INTEGER NOT NULL,
  "consumed_at" INTEGER
);
INSERT INTO tombstone VALUES (3, '00000000-0000-4000-8000-0000000000aa', '00000007-0000-4000-8000-000000000000', 'notes/gone.md', '7777777777777777777777777777777777777777777777777777777777777777', 3, NULL);
CREATE INDEX "idx_asset_custody_fold" ON "asset_custody" ("workspace_id", "rel_path_fold");
CREATE INDEX "idx_asset_custody_inode" ON "asset_custody" ("workspace_id", "inode");
CREATE INDEX "idx_asset_custody_sha256" ON "asset_custody" ("workspace_id", "sha256");
CREATE INDEX "idx_doc_mapping_path" ON "doc_mapping" ("workspace_id", "rel_path");
CREATE INDEX "idx_doc_mapping_path_fold" ON "doc_mapping" ("workspace_id", "rel_path_fold");
CREATE INDEX idx_doc_mapping_inode ON doc_mapping (workspace_id, inode);
CREATE INDEX idx_doc_mapping_content_hash ON doc_mapping (workspace_id, content_hash);
PRAGMA user_version = 15;
