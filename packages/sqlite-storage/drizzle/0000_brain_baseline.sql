CREATE TABLE `doc_keyframe_chunks` (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`upto_seq` integer NOT NULL,
	`chunk_index` integer NOT NULL,
	`bytes` blob NOT NULL,
	PRIMARY KEY(`doc_id`, `epoch`, `upto_seq`, `chunk_index`),
	FOREIGN KEY (`doc_id`,`epoch`,`upto_seq`) REFERENCES `doc_keyframes`(`doc_id`,`epoch`,`upto_seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "doc_keyframe_chunks_payload" CHECK("doc_keyframe_chunks"."chunk_index" >= 1 AND length("doc_keyframe_chunks"."bytes") BETWEEN 1 AND 524288)
);
--> statement-breakpoint
CREATE TABLE `doc_keyframes` (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`upto_seq` integer NOT NULL,
	`bytes0` blob NOT NULL,
	`total_bytes` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `log_bytes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`doc_id`, `epoch`, `upto_seq`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_keyframes_metadata" CHECK(length(CAST("doc_keyframes"."doc_id" AS BLOB)) + length(CAST("doc_keyframes"."epoch" AS BLOB)) <= 524288),
	CONSTRAINT "doc_keyframes_payload" CHECK(length("doc_keyframes"."bytes0") <= 524288 AND "doc_keyframes"."total_bytes" >= length("doc_keyframes"."bytes0") AND "doc_keyframes"."chunk_count" >= 1)
);
--> statement-breakpoint
CREATE TABLE `doc_md_chunks` (
	`chunk_id` integer PRIMARY KEY NOT NULL,
	`doc_id` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`md_text` text NOT NULL, `overlap` text DEFAULT '' NOT NULL CONSTRAINT `doc_md_chunks_overlap_bound` CHECK(length(CAST(`overlap` AS BLOB)) <= 2048),
	FOREIGN KEY (`doc_id`) REFERENCES `doc_md_heads`(`doc_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "doc_md_chunks_payload" CHECK("doc_md_chunks"."chunk_index" >= 0 AND length(CAST("doc_md_chunks"."md_text" AS BLOB)) <= 524288)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `doc_md_chunks_doc_index_unique` ON `doc_md_chunks` (`doc_id`,`chunk_index`);
--> statement-breakpoint
CREATE TABLE `doc_md_heads` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`total_bytes` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `page_title` text, `page_icon` text,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_md_heads_payload" CHECK("doc_md_heads"."total_bytes" >= 0 AND "doc_md_heads"."chunk_count" >= 1 AND length(CAST("doc_md_heads"."doc_id" AS BLOB)) + length(CAST("doc_md_heads"."epoch" AS BLOB)) <= 524288)
);
--> statement-breakpoint
CREATE TABLE `leases` (
	`lease_key` text PRIMARY KEY NOT NULL,
	`holder_id` text NOT NULL,
	`fence_token` integer NOT NULL,
	`acquired_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `principals` (
	`principal_id` text PRIMARY KEY NOT NULL,
	`display_name` text,
	`display_email` text,
	`source` text NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brains" (
	"brain_id" text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL
, `search_initialized` integer DEFAULT 0 NOT NULL, `namespace_revision` integer DEFAULT 0 NOT NULL, `namespace_sort_key_version` integer DEFAULT 0 NOT NULL, `namespace_cursor_secret` blob, `committed_asset_bytes` integer DEFAULT 0 NOT NULL, `description` text DEFAULT '' NOT NULL);
--> statement-breakpoint
CREATE TABLE "brain_membership_operations" (
	`operation_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`snapshot_hash` text NOT NULL,
	`snapshot_json` text NOT NULL,
	`applied_at` integer NOT NULL,
	CONSTRAINT "project_membership_operation_revision" CHECK("brain_membership_operations"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "catalog_events" (
	`event_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`doc_id` text,
	`folder_id` text,
	`op` text NOT NULL,
	`from_name` text,
	`to_name` text,
	`session` text NOT NULL,
	`actor_timestamp` integer NOT NULL,
	`summary` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `asset_id` text REFERENCES assets(asset_id), `doc_log_seq` integer, `symlink_id` text REFERENCES symlinks(symlink_id), `principal_id` text, `actor_client_id` text, `actor_connection_type` text, `actor_session_id` text, `actor_session_name` text,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE "docs" (
	`doc_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`current_epoch` text NOT NULL,
	`deleted_at` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `name_fold` text, `sort_extension` text DEFAULT '.md' NOT NULL, `sort_key` blob, `sort_unicode_key` blob, `sort_upper_rank` integer, `sort_lower_rank` integer, `content_modified_at` integer DEFAULT 0 NOT NULL, `path_revision` integer DEFAULT 0 NOT NULL, `executable` integer DEFAULT false NOT NULL, `restorable_until` integer,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE "folders" (
	`folder_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`deleted_at` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `name_fold` text, `sort_key` blob, `sort_unicode_key` blob, `sort_upper_rank` integer, `sort_lower_rank` integer, `content_modified_at` integer DEFAULT 0 NOT NULL, `restorable_until` integer,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `comment_threads` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`doc_id` text NOT NULL,
	`target` text DEFAULT '{"kind":"text"}' NOT NULL,
	`visibility` text NOT NULL,
	`created_by` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `updated_at` integer, `deleted_at` integer, `deleted_by` text, `principal_id` text, `actor_client_id` text, `actor_connection_type` text, `actor_session_id` text, `actor_session_name` text,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `principals`(`principal_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "comment_threads_visibility" CHECK("comment_threads"."visibility" IN ('shared', 'private')),
	CONSTRAINT "comment_threads_status" CHECK("comment_threads"."status" IN ('open', 'resolved')),
	CONSTRAINT "comment_threads_target" CHECK(json_valid("comment_threads"."target") AND json_type("comment_threads"."target") = 'object')
);
--> statement-breakpoint
CREATE INDEX `comment_threads_doc_idx` ON `comment_threads` (`doc_id`,`status`,`created_at`);
--> statement-breakpoint
CREATE TABLE "comment_messages" (
	`message_id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`created_by` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer, `deleted_at` integer, `deleted_by` text, `principal_id` text, `actor_client_id` text, `actor_connection_type` text, `actor_session_id` text, `actor_session_name` text, `original_body_hash` text,
	FOREIGN KEY (`thread_id`) REFERENCES `comment_threads`(`thread_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `principals`(`principal_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `comment_messages_thread_idx` ON `comment_messages` (`thread_id`,`created_at`,`message_id`);
--> statement-breakpoint
CREATE TABLE `search_jobs` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`through_seq` integer NOT NULL,
	`generation` text NOT NULL,
	`available_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL, `deadline` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `search_jobs_available` ON `search_jobs` (`available_at`);
--> statement-breakpoint
CREATE TABLE `assets` (
	`asset_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`name_fold` text NOT NULL,
	`ext` text NOT NULL,
	`sha256` text NOT NULL,
	`byte_length` integer NOT NULL,
	`content_type` text NOT NULL,
	`uploaded_by` text NOT NULL,
	`uploaded_via` text,
	`deleted_at` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL, `sort_key` blob, `sort_unicode_key` blob, `sort_upper_rank` integer, `sort_lower_rank` integer, `content_modified_at` integer DEFAULT 0 NOT NULL, `digest_kind` text DEFAULT 'sha256' NOT NULL, `part_size` integer, `stored_key` text DEFAULT '' NOT NULL, `content_revision` integer DEFAULT 0 NOT NULL, `path_revision` integer DEFAULT 0 NOT NULL, `executable` integer DEFAULT false NOT NULL, `scan_verdict` text DEFAULT 'not-scanned' NOT NULL, `demoted_from_doc_id` text, `sort_extension` text DEFAULT '' NOT NULL, `restorable_until` integer,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assets_byte_length" CHECK("assets"."byte_length" >= 0),
	CONSTRAINT "assets_sha256" CHECK(length("assets"."sha256") = 64 AND "assets"."sha256" NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "assets_name_present" CHECK(length("assets"."name") > 0 AND length("assets"."name_fold") > 0)
);
--> statement-breakpoint
CREATE TABLE `local_projection_bindings` (
	`binding_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`generation` text NOT NULL,
	`binding_epoch` integer NOT NULL,
	`state` text NOT NULL,
	`root_path` text NOT NULL,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "local_projection_binding_epoch_positive" CHECK("local_projection_bindings"."binding_epoch" > 0),
	CONSTRAINT "local_projection_binding_state" CHECK("local_projection_bindings"."state" IN ('preparing', 'active', 'paused'))
);
--> statement-breakpoint
CREATE TABLE `local_projection_obligations` (
	`operation_id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`binding_id` text NOT NULL,
	`generation` text NOT NULL,
	`binding_epoch` integer NOT NULL,
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`path_revision` integer NOT NULL,
	`rel_path` text NOT NULL,
	`deleted` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`settled_at` integer, `superseded_by` integer,
	FOREIGN KEY (`binding_id`) REFERENCES `local_projection_bindings`(`binding_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "local_projection_path_revision_positive" CHECK("local_projection_obligations"."path_revision" > 0)
);
--> statement-breakpoint
CREATE INDEX `local_projection_document` ON `local_projection_obligations` (`binding_id`,`doc_id`,`operation_id`);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE replica (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     update_bytes BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
--> statement-breakpoint
CREATE TABLE base_content (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     base_bytes   BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
--> statement-breakpoint
CREATE TABLE pending_op (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     op_id        TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     payload      BLOB NOT NULL,
     PRIMARY KEY (workspace_id, doc_id, op_id)
   );
--> statement-breakpoint
CREATE TABLE echo_marker (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     seq          INTEGER NOT NULL,
     PRIMARY KEY (workspace_id, doc_id, rel_path)
   );
--> statement-breakpoint
CREATE TABLE doc_mapping (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     inode        INTEGER,
     size         INTEGER,
     mtime_ms     INTEGER,
     content_hash TEXT,
     remote_revision TEXT,
     seq          INTEGER NOT NULL, file_identity TEXT, rel_path_fold TEXT, `executable` integer DEFAULT false NOT NULL, `file_birth` text,
     PRIMARY KEY (workspace_id, doc_id)
   );
--> statement-breakpoint
CREATE INDEX idx_doc_mapping_path ON doc_mapping (workspace_id, rel_path);
--> statement-breakpoint
CREATE TABLE notice (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT,
     actor        TEXT NOT NULL,
     reason       TEXT NOT NULL,
     detail       TEXT,
     created_seq  INTEGER
   );
--> statement-breakpoint
CREATE TABLE conflict_record (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     reason       TEXT NOT NULL,
     base_text    TEXT NOT NULL,
     ours_text    TEXT NOT NULL,
     theirs_text  TEXT NOT NULL,
     created_seq  INTEGER,
     resolved_at  INTEGER
   );
--> statement-breakpoint
CREATE TABLE quarantine (
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     reason       TEXT NOT NULL,
     PRIMARY KEY (workspace_id, doc_id)
   );
--> statement-breakpoint
CREATE TABLE tombstone (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     workspace_id TEXT NOT NULL,
     doc_id       TEXT NOT NULL,
     rel_path     TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     created_seq  INTEGER NOT NULL,
     consumed_at  INTEGER
   );
--> statement-breakpoint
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
     next_retry_at_ms INTEGER, `origin` text,
     PRIMARY KEY (workspace_id, doc_id)
   );
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE `local_import_files` (
	`binding_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`namespace_key` text NOT NULL,
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`content_hash` text NOT NULL,
	`seen_round` text NOT NULL,
	PRIMARY KEY(`binding_id`, `rel_path`),
	FOREIGN KEY (`binding_id`) REFERENCES `local_import_manifests`(`binding_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `local_import_namespace_unique` ON `local_import_files` (`binding_id`,`namespace_key`);
--> statement-breakpoint
CREATE TABLE `local_import_manifests` (
	`binding_id` text PRIMARY KEY NOT NULL,
	`root_device` text NOT NULL,
	`root_inode` text NOT NULL,
	`namespace_version` integer NOT NULL,
	`inventory_round` text NOT NULL,
	`verified_round` text, `root_volume_uuid` text, `root_birth_ns` text,
	FOREIGN KEY (`binding_id`) REFERENCES `local_projection_bindings`(`binding_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `local_projected_folders` (
	`binding_id` text NOT NULL,
	`folder_id` text NOT NULL,
	`generation` text NOT NULL,
	`binding_epoch` integer NOT NULL,
	`rel_path` text NOT NULL,
	`device` text NOT NULL,
	`inode` text NOT NULL, `birth` text,
	PRIMARY KEY(`binding_id`, `folder_id`),
	FOREIGN KEY (`binding_id`) REFERENCES `local_projection_bindings`(`binding_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX idx_doc_mapping_path_fold ON doc_mapping (workspace_id, rel_path_fold);
--> statement-breakpoint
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
     seq           INTEGER NOT NULL, etag TEXT, `cloud_path` text,
     PRIMARY KEY (workspace_id, asset_id),
     CHECK ((inode IS NULL) = (size IS NULL) AND (size IS NULL) = (mtime_ms IS NULL))
   );
--> statement-breakpoint
CREATE INDEX idx_asset_custody_fold ON asset_custody (workspace_id, rel_path_fold);
--> statement-breakpoint
CREATE INDEX idx_asset_custody_inode ON asset_custody (workspace_id, inode);
--> statement-breakpoint
CREATE INDEX idx_asset_custody_sha256 ON asset_custody (workspace_id, sha256);
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE `directory_revisions` (
	`parent_folder_key` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`child_count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	CONSTRAINT "directory_revision_nonnegative" CHECK("directory_revisions"."revision" >= 0),
	CONSTRAINT "directory_child_count_nonnegative" CHECK("directory_revisions"."child_count" >= 0)
);
--> statement-breakpoint
CREATE INDEX `assets_parent_natural_live` ON `assets` (`parent_folder_id`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_upper_live` ON `assets` (`parent_folder_id`,`sort_upper_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_lower_live` ON `assets` (`parent_folder_id`,`sort_lower_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_unicode_live` ON `assets` (`parent_folder_id`,`sort_unicode_key`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_modified_live` ON `assets` (`parent_folder_id`,"content_modified_at" DESC,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_modified_upper_live` ON `assets` (`parent_folder_id`,"content_modified_at" DESC,`sort_upper_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_modified_lower_live` ON `assets` (`parent_folder_id`,"content_modified_at" DESC,`sort_lower_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_modified_unicode_live` ON `assets` (`parent_folder_id`,"content_modified_at" DESC,`sort_unicode_key`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_natural_live` ON `docs` (`parent_folder_id`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_upper_live` ON `docs` (`parent_folder_id`,`sort_upper_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_lower_live` ON `docs` (`parent_folder_id`,`sort_lower_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_unicode_live` ON `docs` (`parent_folder_id`,`sort_unicode_key`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_type_live` ON `docs` (`parent_folder_id`,`sort_extension`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_type_upper_live` ON `docs` (`parent_folder_id`,`sort_extension`,`sort_upper_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_type_lower_live` ON `docs` (`parent_folder_id`,`sort_extension`,`sort_lower_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_type_unicode_live` ON `docs` (`parent_folder_id`,`sort_extension`,`sort_unicode_key`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_modified_live` ON `docs` (`parent_folder_id`,"content_modified_at" DESC,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_modified_upper_live` ON `docs` (`parent_folder_id`,"content_modified_at" DESC,`sort_upper_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_modified_lower_live` ON `docs` (`parent_folder_id`,"content_modified_at" DESC,`sort_lower_rank`,`sort_key`,`name`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `docs_parent_modified_unicode_live` ON `docs` (`parent_folder_id`,"content_modified_at" DESC,`sort_unicode_key`,`doc_id`) WHERE "docs"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_natural_live` ON `folders` (`parent_folder_id`,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_upper_live` ON `folders` (`parent_folder_id`,`sort_upper_rank`,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_lower_live` ON `folders` (`parent_folder_id`,`sort_lower_rank`,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_unicode_live` ON `folders` (`parent_folder_id`,`sort_unicode_key`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_modified_live` ON `folders` (`parent_folder_id`,"content_modified_at" DESC,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_modified_upper_live` ON `folders` (`parent_folder_id`,"content_modified_at" DESC,`sort_upper_rank`,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_modified_lower_live` ON `folders` (`parent_folder_id`,"content_modified_at" DESC,`sort_lower_rank`,`sort_key`,`name`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `folders_parent_modified_unicode_live` ON `folders` (`parent_folder_id`,"content_modified_at" DESC,`sort_unicode_key`,`folder_id`) WHERE "folders"."deleted_at" is null;
--> statement-breakpoint
CREATE TABLE `upload_parts` (
	`upload_id` text NOT NULL,
	`part_number` integer NOT NULL,
	`size` integer,
	`sha256` text,
	`r2_etag` text,
	`received_at` integer,
	`lease_token` text,
	`lease_expires_at` integer,
	PRIMARY KEY(`upload_id`, `part_number`),
	FOREIGN KEY (`upload_id`) REFERENCES `uploads`(`upload_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "upload_parts_number" CHECK("upload_parts"."part_number" >= 1),
	CONSTRAINT "upload_parts_received_or_leased" CHECK(("upload_parts"."sha256" IS NULL OR "upload_parts"."lease_token" IS NULL) AND ("upload_parts"."sha256" IS NULL) = ("upload_parts"."received_at" IS NULL) AND ("upload_parts"."sha256" IS NULL) = ("upload_parts"."size" IS NULL)),
	CONSTRAINT "upload_parts_sha256" CHECK("upload_parts"."sha256" IS NULL OR (length("upload_parts"."sha256") = 64 AND "upload_parts"."sha256" NOT GLOB '*[^0-9a-f]*'))
);
--> statement-breakpoint
CREATE TABLE `skill_copy_placements` (
	"brain_id" text NOT NULL,
	`skill_name` text NOT NULL,
	`copy_path` text NOT NULL,
	`synced_hash` text NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	PRIMARY KEY("brain_id", `skill_name`, `copy_path`),
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE "uploads" (
	`upload_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`asset_id` text NOT NULL,
	`replace_expected_etag` text,
	`state` text NOT NULL,
	`reason` text,
	`end_cause` text,
	`mode` text NOT NULL,
	`declared_size` integer NOT NULL,
	`declared_content_type` text NOT NULL,
	`declared_ext` text NOT NULL,
	`admitted_ext` text,
	`admitted_content_type` text,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`name_fold` text NOT NULL,
	`sha256_claim` text,
	`stored_key` text,
	`r2_upload_id` text,
	`part_size` integer NOT NULL,
	`part_count` integer NOT NULL,
	`uploaded_by` text NOT NULL,
	`uploaded_via` text,
	`idempotency_key` text,
	`request_hash` text,
	`result` text,
	`sort_key` blob,
	`sort_unicode_key` blob,
	`sort_upper_rank` integer,
	`sort_lower_rank` integer,
	`created_at` integer NOT NULL,
	`last_progress_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`hard_expires_at` integer NOT NULL,
	`ended_at` integer,
	`abort_after` integer, `usage_before_committed_bytes` integer, `usage_before_reserved_bytes` integer, `channel` text, `request_id` text, `agent_hold` integer, `part_sha256_claims` text, `part_token_hash` text, `part_token_expires_at` integer, `part_token_subject` text, `part_token_grant_id` text, `part_token_owner_id` text, `sync_binding_id` text, `sync_batch_id` text, `sync_operation_id` text, `executable` integer, `demoted_from_doc_id` text, `sort_extension` text DEFAULT '' NOT NULL, `superseded_part_token_hash` text,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "uploads_state" CHECK("uploads"."state" IN ('uploading', 'unfinished', 'complete', 'discarded')),
	CONSTRAINT "uploads_reason" CHECK("uploads"."reason" IS NULL OR "uploads"."reason" IN ('failed', 'expired', 'abandoned', 'discarded')),
	CONSTRAINT "uploads_mode" CHECK("uploads"."mode" IN ('single', 'parts')),
	CONSTRAINT "uploads_sizes" CHECK("uploads"."declared_size" >= 0 AND "uploads"."part_size" >= 0 AND "uploads"."part_count" >= 1 AND ("uploads"."part_size" > 0 OR "uploads"."declared_size" = 0)),
	CONSTRAINT "uploads_name_present" CHECK(length("uploads"."name") > 0 AND length("uploads"."name_fold") > 0)
);
--> statement-breakpoint
CREATE INDEX `uploads_open_by_principal` ON `uploads` ("brain_id",`uploaded_by`) WHERE "uploads"."state" IN ('uploading', 'unfinished');
--> statement-breakpoint
CREATE INDEX `uploads_expiry_due` ON `uploads` (`expires_at`) WHERE "uploads"."state" = 'uploading';
--> statement-breakpoint
CREATE INDEX `uploads_abort_due` ON `uploads` (`abort_after`) WHERE "uploads"."abort_after" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `stored_objects` (
	"brain_id" text NOT NULL,
	`stored_key` text NOT NULL,
	`byte_length` integer NOT NULL,
	PRIMARY KEY("brain_id", `stored_key`),
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stored_objects_byte_length" CHECK("stored_objects"."byte_length" >= 0),
	CONSTRAINT "stored_objects_key_present" CHECK(length("stored_objects"."stored_key") > 0)
);
--> statement-breakpoint
CREATE TABLE `archive_pacing` (
	"brain_id" text NOT NULL,
	`pass` text NOT NULL,
	`failures` integer NOT NULL,
	`started_at` integer NOT NULL,
	`failed_at` integer NOT NULL,
	`paced_until` integer,
	PRIMARY KEY("brain_id", `pass`),
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "archive_pacing_pass" CHECK("archive_pacing"."pass" IN ('seal', 'prune'))
);
--> statement-breakpoint
CREATE TABLE `archive_prune_state` (
	"brain_id" text PRIMARY KEY NOT NULL,
	`due_at` integer,
	`reported_at` integer,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `archive_timelines` (
	"brain_id" text PRIMARY KEY NOT NULL,
	`timeline` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `doc_log_state` (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`head_seq` integer NOT NULL,
	`archived_through` integer DEFAULT 0 NOT NULL,
	`truncated_through` integer DEFAULT 0 NOT NULL,
	`truncated_session` text,
	`truncated_actor_timestamp` integer,
	`block_cause` text,
	`prune_parked` text,
	`pending_bytes` integer DEFAULT 0 NOT NULL,
	`pending_since` integer,
	`last_edit_at` integer,
	`live_bytes` integer DEFAULT 0 NOT NULL,
	`seal_errors` integer DEFAULT 0 NOT NULL,
	`prune_errors` integer DEFAULT 0 NOT NULL,
	`seal_failures` integer DEFAULT 0 NOT NULL,
	`seal_retry_at` integer,
	`seal_failed_at` integer,
	`prune_failures` integer DEFAULT 0 NOT NULL,
	`prune_retry_at` integer,
	`prune_failed_at` integer,
	`seal_due_at` integer, `log_bytes` integer DEFAULT 0 NOT NULL, `verified_through` integer DEFAULT 0 NOT NULL, `block_retry_at` integer, `block_repeats` integer DEFAULT 0 NOT NULL, `park_retry_at` integer, `park_repeats` integer DEFAULT 0 NOT NULL, `truncated_principal_id` text, `truncated_actor_client_id` text, `truncated_actor_connection_type` text, `truncated_actor_session_id` text, `truncated_actor_session_name` text,
	PRIMARY KEY(`doc_id`, `epoch`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_log_state_positions" CHECK("doc_log_state"."truncated_through" >= 0 AND "doc_log_state"."truncated_through" <= "doc_log_state"."archived_through" AND "doc_log_state"."archived_through" <= "doc_log_state"."head_seq")
);
--> statement-breakpoint
CREATE INDEX `doc_log_state_pending_since_idx` ON `doc_log_state` (`pending_since`) WHERE "doc_log_state"."pending_since" is not null and "doc_log_state"."block_cause" is null;
--> statement-breakpoint
CREATE INDEX `doc_log_state_seal_due_at_idx` ON `doc_log_state` (`seal_due_at`) WHERE "doc_log_state"."seal_due_at" is not null;
--> statement-breakpoint
CREATE INDEX `doc_log_state_seal_failed_at_idx` ON `doc_log_state` (`seal_failed_at`) WHERE "doc_log_state"."seal_failed_at" is not null;
--> statement-breakpoint
CREATE TABLE `doc_prune_attempts` (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`through_seq` integer NOT NULL,
	`starts` integer DEFAULT 0 NOT NULL,
	`unfinished_starts` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	PRIMARY KEY(`doc_id`, `epoch`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_prune_attempts_range" CHECK("doc_prune_attempts"."through_seq" >= 1)
);
--> statement-breakpoint
CREATE TABLE `recent_writes` (
	`doc_id` text NOT NULL,
	`session` text NOT NULL,
	`principal` text NOT NULL,
	`command_hash` text,
	`actor_timestamp` integer NOT NULL,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `recent_writes_session_actor_timestamp_idx` ON `recent_writes` (`session`,`actor_timestamp`);
--> statement-breakpoint
CREATE INDEX `recent_writes_actor_timestamp_idx` ON `recent_writes` (`actor_timestamp`);
--> statement-breakpoint
CREATE TABLE `seal_thresholds` (
	`id` integer PRIMARY KEY NOT NULL,
	`pending_bytes` integer NOT NULL,
	`idle_ms` integer NOT NULL,
	`idle_min_bytes` integer NOT NULL,
	`max_wait_ms` integer NOT NULL,
	CONSTRAINT "seal_thresholds_singleton" CHECK("seal_thresholds"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "brain_identity_state" (
	`singleton` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`snapshot_hash` text,
	`suspended` integer DEFAULT false NOT NULL,
	CONSTRAINT "project_identity_singleton" CHECK("brain_identity_state"."singleton" = 'project'),
	CONSTRAINT "project_identity_revision" CHECK("brain_identity_state"."revision" >= 0),
	CONSTRAINT "project_identity_suspended" CHECK("brain_identity_state"."suspended" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uploads_part_token_hash_unique` ON `uploads` (`part_token_hash`) WHERE "uploads"."part_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "brain_feed_consumers" (
	`name` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`gen` integer NOT NULL,
	`acked_pos` integer DEFAULT 0 NOT NULL,
	`last_pull_at` integer NOT NULL,
	CONSTRAINT "project_feed_consumers_acked" CHECK("brain_feed_consumers"."acked_pos" >= 0)
);
--> statement-breakpoint
CREATE TABLE `removed_docs_journal` (
	"brain_id" text NOT NULL,
	`doc_name` text NOT NULL,
	`kind` text NOT NULL,
	`new_doc_name` text,
	`added_at` integer NOT NULL,
	PRIMARY KEY("brain_id", `doc_name`),
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "removed_docs_journal_kind" CHECK("removed_docs_journal"."kind" IN ('deleted', 'renamed')),
	CONSTRAINT "removed_docs_journal_rename_target" CHECK(("removed_docs_journal"."kind" = 'renamed') = ("removed_docs_journal"."new_doc_name" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "brain_feed_deliveries" (
	`consumer` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`through_pos` integer NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`retry_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`consumer`) REFERENCES "brain_feed_subscriptions"(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE "brain_feed_subscriptions" (
	`next_delivery_at` integer DEFAULT 0 NOT NULL,
	`name` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`gen` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sync_batches` (
	`batch_id` text PRIMARY KEY NOT NULL,
	`binding_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`review_id` text NOT NULL,
	`review_revision` integer NOT NULL,
	`safety_generation` integer NOT NULL,
	`policy_version` integer NOT NULL,
	`idempotency_key` text NOT NULL,
	`registration_hash` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`operation_count` integer NOT NULL,
	`status` text NOT NULL,
	`execution_generation` integer NOT NULL,
	`summary_digest` text,
	`created_at` integer NOT NULL,
	`closed_at` integer,
	`acknowledged_at` integer, `staged` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`binding_id`) REFERENCES `sync_bindings`(`binding_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sync_batches_status" CHECK("sync_batches"."status" IN ('open', 'sealed', 'completed', 'compacted')),
	CONSTRAINT "sync_batches_counts" CHECK("sync_batches"."sequence" >= 1 AND "sync_batches"."operation_count" >= 1 AND "sync_batches"."execution_generation" >= 1),
	CONSTRAINT "sync_batches_terminal" CHECK(("sync_batches"."status" = 'open') = ("sync_batches"."closed_at" IS NULL) AND ("sync_batches"."status" = 'open') = ("sync_batches"."summary_digest" IS NULL)),
	CONSTRAINT "sync_batches_acknowledged" CHECK(("sync_batches"."status" = 'compacted') = ("sync_batches"."acknowledged_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_batches_sequence_unique` ON `sync_batches` (`binding_id`,`sequence`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_batches_idempotency_unique` ON `sync_batches` (`binding_id`,`idempotency_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_batches_open_unique` ON `sync_batches` (`binding_id`) WHERE "sync_batches"."status" = 'open';
--> statement-breakpoint
CREATE TABLE `sync_bindings` (
	`binding_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`principal_id` text NOT NULL,
	`client_binding_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	`protocol` integer NOT NULL,
	`status` text NOT NULL,
	`next_sequence` integer NOT NULL,
	`closed_sequence` integer NOT NULL,
	`replaced_by` text,
	`replacement_sealed_batch_id` text,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sync_bindings_status" CHECK("sync_bindings"."status" IN ('active', 'revoked')),
	CONSTRAINT "sync_bindings_protocol" CHECK("sync_bindings"."protocol" >= 1),
	CONSTRAINT "sync_bindings_sequences" CHECK("sync_bindings"."closed_sequence" >= 0 AND "sync_bindings"."next_sequence" > "sync_bindings"."closed_sequence"),
	CONSTRAINT "sync_bindings_revocation" CHECK(("sync_bindings"."status" = 'active' AND "sync_bindings"."revoked_at" IS NULL AND "sync_bindings"."replaced_by" IS NULL) OR ("sync_bindings"."status" = 'revoked' AND "sync_bindings"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_bindings_client_unique` ON `sync_bindings` ("brain_id",`principal_id`,`client_binding_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_bindings_incarnation_unique` ON `sync_bindings` (`incarnation_id`);
--> statement-breakpoint
CREATE TABLE `sync_operations` (
	`batch_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`kind` text NOT NULL,
	`descriptor` text NOT NULL,
	`operation_hash` text NOT NULL,
	`dependencies` text NOT NULL,
	`produced` text NOT NULL,
	`state` text NOT NULL,
	`receipt` text,
	`refusal_reason` text,
	`cleanup` text NOT NULL,
	`terminal_at` integer,
	PRIMARY KEY(`batch_id`, `operation_id`),
	FOREIGN KEY (`batch_id`) REFERENCES `sync_batches`(`batch_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sync_operations_state" CHECK("sync_operations"."state" IN ('pending', 'applied', 'refused')),
	CONSTRAINT "sync_operations_cleanup" CHECK("sync_operations"."cleanup" IN ('none', 'pending', 'complete')),
	CONSTRAINT "sync_operations_terminal" CHECK(("sync_operations"."state" = 'pending' AND "sync_operations"."receipt" IS NULL AND "sync_operations"."refusal_reason" IS NULL AND "sync_operations"."terminal_at" IS NULL AND "sync_operations"."cleanup" = 'none') OR ("sync_operations"."state" = 'applied' AND "sync_operations"."receipt" IS NOT NULL AND "sync_operations"."refusal_reason" IS NULL AND "sync_operations"."terminal_at" IS NOT NULL AND "sync_operations"."cleanup" IN ('pending', 'complete')) OR ("sync_operations"."state" = 'refused' AND "sync_operations"."receipt" IS NULL AND "sync_operations"."refusal_reason" IS NOT NULL AND "sync_operations"."terminal_at" IS NOT NULL AND "sync_operations"."cleanup" = 'none')),
	CONSTRAINT "sync_operations_json" CHECK(json_valid("sync_operations"."descriptor") AND json_valid("sync_operations"."dependencies") AND json_type("sync_operations"."dependencies") = 'array' AND json_valid("sync_operations"."produced") AND json_type("sync_operations"."produced") = 'array' AND ("sync_operations"."receipt" IS NULL OR json_valid("sync_operations"."receipt")))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_operations_ordinal_unique` ON `sync_operations` (`batch_id`,`ordinal`);
--> statement-breakpoint
CREATE TABLE `sync_batch_pages` (
	`batch_id` text NOT NULL,
	`page_index` integer NOT NULL,
	`operation_count` integer NOT NULL,
	`page_hash` text NOT NULL,
	`operations` text NOT NULL,
	PRIMARY KEY(`batch_id`, `page_index`),
	FOREIGN KEY (`batch_id`) REFERENCES `sync_batches`(`batch_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sync_batch_pages_counts" CHECK("sync_batch_pages"."page_index" >= 0 AND "sync_batch_pages"."operation_count" >= 1),
	CONSTRAINT "sync_batch_pages_json" CHECK(json_valid("sync_batch_pages"."operations") AND json_type("sync_batch_pages"."operations") = 'array')
);
--> statement-breakpoint
CREATE INDEX `uploads_parent_held` ON `uploads` (`parent_folder_id`,`sort_key`,`name`,`asset_id`) WHERE state IN ('uploading', 'unfinished') AND replace_expected_etag IS NULL AND sync_operation_id IS NULL;
--> statement-breakpoint
CREATE TABLE `page_demotion` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`created_ms` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`)
);
--> statement-breakpoint
CREATE TABLE "brain_access_renewals" (
	`credential_hash` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`owner_id` text NOT NULL,
	`revision` text NOT NULL,
	`basis` text NOT NULL,
	`not_after` integer NOT NULL,
	`authorization_json` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `doc_archive_objects` (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`object_key` text NOT NULL,
	`archive_timeline` text NOT NULL,
	`attempt_planned_at` integer NOT NULL,
	`kind` text NOT NULL,
	`from_seq` integer NOT NULL,
	`through_seq` integer NOT NULL,
	`payload_type` text,
	`fragment_index` integer,
	`fragment_offset` integer,
	`payload_total` integer,
	`stored_bytes` integer NOT NULL,
	`uncompressed_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`content_sha256` text NOT NULL,
	`committed_at` integer,
	`verified_at` integer,
	PRIMARY KEY(`doc_id`, `epoch`, `object_key`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_archive_objects_shape" CHECK("doc_archive_objects"."from_seq" >= 1 AND "doc_archive_objects"."through_seq" >= "doc_archive_objects"."from_seq" AND "doc_archive_objects"."stored_bytes" >= 0 AND "doc_archive_objects"."uncompressed_bytes" >= 0 AND ("doc_archive_objects"."kind" = 'rows' AND "doc_archive_objects"."payload_type" IS NULL AND "doc_archive_objects"."fragment_index" IS NULL AND "doc_archive_objects"."fragment_offset" IS NULL AND "doc_archive_objects"."payload_total" IS NULL OR "doc_archive_objects"."kind" = 'fragment' AND "doc_archive_objects"."payload_type" IS NOT NULL AND "doc_archive_objects"."payload_type" IN ('keyframe', 'row') AND "doc_archive_objects"."from_seq" = "doc_archive_objects"."through_seq" AND "doc_archive_objects"."fragment_index" IS NOT NULL AND "doc_archive_objects"."fragment_index" >= 0 AND "doc_archive_objects"."fragment_offset" IS NOT NULL AND "doc_archive_objects"."fragment_offset" >= 0 AND "doc_archive_objects"."payload_total" IS NOT NULL AND "doc_archive_objects"."payload_total" >= "doc_archive_objects"."fragment_offset" + "doc_archive_objects"."uncompressed_bytes"))
);
--> statement-breakpoint
CREATE INDEX `doc_archive_objects_range_idx` ON `doc_archive_objects` (`doc_id`,`epoch`,`kind`,`from_seq`);
--> statement-breakpoint
CREATE INDEX `doc_log_state_block_retry_at_idx` ON `doc_log_state` (`block_retry_at`) WHERE "doc_log_state"."block_retry_at" is not null;
--> statement-breakpoint
CREATE INDEX `doc_log_state_park_retry_at_idx` ON `doc_log_state` (`park_retry_at`) WHERE "doc_log_state"."park_retry_at" is not null;
--> statement-breakpoint
CREATE TABLE `local_displaced_versions` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`displaced_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`, `content_hash`)
);
--> statement-breakpoint
CREATE INDEX `local_displaced_versions_expiry` ON `local_displaced_versions` (`displaced_at`);
--> statement-breakpoint
CREATE INDEX `catalog_events_doc_idx` ON `catalog_events` (`doc_id`,`actor_timestamp`);
--> statement-breakpoint
CREATE INDEX `catalog_events_vacating_idx` ON `catalog_events` ("brain_id",`actor_timestamp`) WHERE "catalog_events"."doc_id" IS NOT NULL AND "catalog_events"."op" IN ('rename', 'delete');
--> statement-breakpoint
CREATE INDEX `catalog_events_vacated_name_idx` ON `catalog_events` ("brain_id",`from_name`,`actor_timestamp`) WHERE "catalog_events"."doc_id" IS NOT NULL AND "catalog_events"."op" IN ('rename', 'delete');
--> statement-breakpoint
CREATE TABLE `asset_versions` (
	`asset_id` text NOT NULL,
	`seq` integer NOT NULL,
	`version_id` text NOT NULL,
	`sha256` text NOT NULL,
	`digest_kind` text NOT NULL,
	`part_size` integer,
	`stored_key` text NOT NULL,
	`ext` text NOT NULL,
	`content_type` text NOT NULL,
	`byte_length` integer NOT NULL,
	`name` text NOT NULL,
	`executable` integer NOT NULL,
	`scan_verdict` text NOT NULL,
	`source` text NOT NULL,
	`session` text NOT NULL,
	`created_at` integer NOT NULL,
	`restored_from_seq` integer, `principal_id` text, `actor_client_id` text, `actor_connection_type` text, `actor_session_id` text, `actor_session_name` text,
	PRIMARY KEY(`asset_id`, `seq`),
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`asset_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "asset_versions_seq" CHECK("asset_versions"."seq" >= 1),
	CONSTRAINT "asset_versions_version_id" CHECK(length("asset_versions"."version_id") > 0),
	CONSTRAINT "asset_versions_sha256" CHECK(length("asset_versions"."sha256") = 64 AND "asset_versions"."sha256" NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "asset_versions_digest_kind" CHECK("asset_versions"."digest_kind" IN ('sha256', 'sha256-parts')),
	CONSTRAINT "asset_versions_byte_length" CHECK("asset_versions"."byte_length" >= 0),
	CONSTRAINT "asset_versions_stored_key_present" CHECK(length("asset_versions"."stored_key") > 0),
	CONSTRAINT "asset_versions_name_present" CHECK(length("asset_versions"."name") > 0),
	CONSTRAINT "asset_versions_source" CHECK("asset_versions"."source" IN ('upload', 'agent', 'synced-folder', 'editor-save', 'restored', 'existing')),
	CONSTRAINT "asset_versions_restored_from" CHECK(("asset_versions"."source" = 'restored') = ("asset_versions"."restored_from_seq" IS NOT NULL) AND ("asset_versions"."restored_from_seq" IS NULL OR ("asset_versions"."restored_from_seq" >= 1 AND "asset_versions"."restored_from_seq" < "asset_versions"."seq")))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `asset_versions_version_id_unique` ON `asset_versions` (`version_id`);
--> statement-breakpoint
CREATE INDEX `asset_versions_digest` ON `asset_versions` (`asset_id`,`sha256`,`seq`);
--> statement-breakpoint
CREATE INDEX `idx_base_content_seq` ON `base_content` (`workspace_id`,`doc_id`,`seq`);
--> statement-breakpoint
CREATE TABLE `doc_cleanup` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`retry_at` integer,
	`errors` integer DEFAULT 0 NOT NULL,
	`parked` text,
	`purged_bytes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_cleanup_parked" CHECK("doc_cleanup"."parked" IS NULL OR "doc_cleanup"."parked" IN ('object-missing', 'object-mismatch', 'repeated-errors', 'too-large') OR "doc_cleanup"."parked" LIKE 'blocked:%')
);
--> statement-breakpoint
CREATE TABLE `doc_cleanup_schedule` (
	"brain_id" text PRIMARY KEY NOT NULL,
	`due_at` integer,
	`computed_at` integer NOT NULL,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `docs_deleted_at_idx` ON `docs` (`deleted_at`) WHERE "docs"."deleted_at" is not null;
--> statement-breakpoint
CREATE TABLE `lg_dep` (
	`key` text NOT NULL,
	`source_id` integer NOT NULL,
	PRIMARY KEY(`key`, `source_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `lg_doc` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`doc_id` text NOT NULL,
	`name` text NOT NULL,
	`id_key` text NOT NULL,
	`path_slug` text,
	`base_slug` text,
	`indexed` integer DEFAULT 0 NOT NULL,
	`title` text,
	`meta` text,
	`links` text DEFAULT '[]' NOT NULL,
	`deps` text DEFAULT '[]' NOT NULL,
	`tags_lit` text DEFAULT '[]' NOT NULL, `sort_path` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lg_doc_doc_id_unique` ON `lg_doc` (`doc_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `lg_doc_name_unique` ON `lg_doc` (`name`);
--> statement-breakpoint
CREATE INDEX `lg_doc_id_key` ON `lg_doc` (`id_key`);
--> statement-breakpoint
CREATE INDEX `lg_doc_path_slug` ON `lg_doc` (`path_slug`) WHERE "lg_doc"."path_slug" is not null;
--> statement-breakpoint
CREATE INDEX `lg_doc_base_slug` ON `lg_doc` (`base_slug`) WHERE "lg_doc"."base_slug" is not null;
--> statement-breakpoint
CREATE TABLE `lg_edge` (
	`source_id` integer NOT NULL,
	`target` text NOT NULL,
	`target_id` integer,
	`anchor` text,
	`form` text NOT NULL,
	PRIMARY KEY(`source_id`, `target`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `lg_edge_target` ON `lg_edge` (`target`);
--> statement-breakpoint
CREATE TABLE `lg_ext` (
	`source_id` integer NOT NULL,
	`url` text NOT NULL,
	`label` text,
	PRIMARY KEY(`source_id`, `url`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `lg_tag` (
	`tag` text NOT NULL,
	`source_id` integer NOT NULL,
	PRIMARY KEY(`tag`, `source_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `link_resolve_pending` (
	`chunk_id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`items` text NOT NULL,
	`available_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "link_resolve_pending_kind" CHECK("link_resolve_pending"."kind" IN ('keys', 'docs'))
);
--> statement-breakpoint
CREATE INDEX `link_resolve_pending_available` ON `link_resolve_pending` (`available_at`);
--> statement-breakpoint
CREATE TABLE `link_resolve_queue` (
	`source_id` integer PRIMARY KEY NOT NULL,
	`enqueued_at` integer NOT NULL,
	`available_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `link_resolve_queue_available` ON `link_resolve_queue` (`available_at`);
--> statement-breakpoint
CREATE TABLE `lg_backfill_retry` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`attempts` integer NOT NULL,
	`available_at` integer NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `lg_mirror_wait` (
	`cause` text NOT NULL,
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`cause`, `doc_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `lg_rename` (
	`rename_id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `lg_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `link_resolve_queue_attempts` ON `link_resolve_queue` (`attempts`);
--> statement-breakpoint
CREATE INDEX `lg_ext_url` ON `lg_ext` (`url`);
--> statement-breakpoint
CREATE INDEX `comment_threads_created_idx` ON `comment_threads` ("created_at" DESC,`thread_id`);
--> statement-breakpoint
CREATE INDEX `local_projection_unsettled` ON `local_projection_obligations` (`binding_id`,`operation_id`) WHERE "local_projection_obligations"."settled_at" IS NULL AND "local_projection_obligations"."superseded_by" IS NULL;
--> statement-breakpoint
CREATE INDEX `assets_parent_type_live` ON `assets` (`parent_folder_id`,`sort_extension`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_type_upper_live` ON `assets` (`parent_folder_id`,`sort_extension`,`sort_upper_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_type_lower_live` ON `assets` (`parent_folder_id`,`sort_extension`,`sort_lower_rank`,`sort_key`,`name`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE INDEX `assets_parent_type_unicode_live` ON `assets` (`parent_folder_id`,`sort_extension`,`sort_unicode_key`,`asset_id`) WHERE "assets"."deleted_at" is null;
--> statement-breakpoint
CREATE TABLE "brain_feed" (
	`kind` text NOT NULL,
	`entity_id` text NOT NULL,
	`feed_pos` integer NOT NULL,
	`stamped_at` integer NOT NULL,
	`deleted` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`kind`, `entity_id`),
	CONSTRAINT "project_feed_kind" CHECK("brain_feed"."kind" IN ('asset', 'doc', 'folder', 'symlink')),
	CONSTRAINT "project_feed_deleted" CHECK("brain_feed"."deleted" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "brain_feed_state" (
	`id` integer PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`head_pos` integer DEFAULT 0 NOT NULL,
	`prune_floor` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT 0 NOT NULL,
	`suspended` integer DEFAULT 0 NOT NULL,
	`backfill_kind` text DEFAULT 'asset' NOT NULL,
	`backfill_entity_id` text DEFAULT '' NOT NULL,
	`backfill_complete` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "project_feed_state_singleton" CHECK("brain_feed_state"."id" = 1),
	CONSTRAINT "project_feed_state_positions" CHECK("brain_feed_state"."prune_floor" >= 0 AND "brain_feed_state"."prune_floor" <= "brain_feed_state"."head_pos"),
	CONSTRAINT "project_feed_state_flags" CHECK("brain_feed_state"."enabled" IN (0, 1) AND "brain_feed_state"."suspended" IN (0, 1) AND "brain_feed_state"."backfill_complete" IN (0, 1)),
	CONSTRAINT "project_feed_state_backfill_kind" CHECK("brain_feed_state"."backfill_kind" IN ('asset', 'doc', 'folder', 'symlink'))
);
--> statement-breakpoint
CREATE TABLE `symlinks` (
	`symlink_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`name_fold` text NOT NULL,
	`target` text NOT NULL,
	`target_kind` text NOT NULL,
	`deleted_at` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_folder_id`) REFERENCES `folders`(`folder_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "symlinks_name_present" CHECK(length("symlinks"."name") > 0 AND length("symlinks"."name_fold") > 0),
	CONSTRAINT "symlinks_target_present" CHECK(length("symlinks"."target") > 0),
	CONSTRAINT "symlinks_target_kind" CHECK("symlinks"."target_kind" IN ('page', 'file', 'folder', 'unknown'))
);
--> statement-breakpoint
CREATE INDEX `symlinks_parent_live` ON `symlinks` (`parent_folder_id`,`name`,`symlink_id`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE INDEX `assets_restorable_until` ON `assets` ("brain_id",`restorable_until`) WHERE "assets"."restorable_until" is not null;
--> statement-breakpoint
CREATE INDEX `docs_restorable_until` ON `docs` ("brain_id",`restorable_until`) WHERE "docs"."restorable_until" is not null;
--> statement-breakpoint
CREATE INDEX `folders_restorable_until` ON `folders` ("brain_id",`restorable_until`) WHERE "folders"."restorable_until" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX `assets_brain_parent_name_fold_live_unique` ON `assets` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name_fold`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE INDEX `assets_brain_parent_sha_live` ON `assets` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`sha256`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE INDEX `assets_brain_sha` ON `assets` (`brain_id`,`sha256`);
--> statement-breakpoint
CREATE UNIQUE INDEX `folders_brain_parent_name_fold_live_unique` ON `folders` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name_fold`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE UNIQUE INDEX `folders_brain_parent_name_live_unique` ON `folders` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE UNIQUE INDEX `local_projection_brain_unique` ON `local_projection_bindings` (`brain_id`);
--> statement-breakpoint
CREATE INDEX `brain_access_renewals_owner` ON `brain_access_renewals` (`owner_id`);
--> statement-breakpoint
CREATE INDEX `brain_access_renewals_subject` ON `brain_access_renewals` (`subject`);
--> statement-breakpoint
CREATE INDEX `brain_feed_pos` ON `brain_feed` (`feed_pos`);
--> statement-breakpoint
CREATE INDEX `brain_feed_tombstone_pos` ON `brain_feed` (`feed_pos`) WHERE "brain_feed"."deleted" = 1;
--> statement-breakpoint
CREATE UNIQUE INDEX `symlinks_brain_parent_name_fold_live_unique` ON `symlinks` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name_fold`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE UNIQUE INDEX `uploads_brain_parent_name_fold_held_unique` ON `uploads` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name_fold`) WHERE state IN ('uploading', 'unfinished') AND replace_expected_etag IS NULL AND sync_operation_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `uploads_brain_principal_key_unique` ON `uploads` (`brain_id`,`uploaded_by`,`idempotency_key`) WHERE "uploads"."idempotency_key" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `skill_copy_conversions` (
	`brain_id` text PRIMARY KEY NOT NULL,
	`completed_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `skill_imports` (
	`brain_id` text NOT NULL,
	`skill_name` text NOT NULL,
	`entry_json` text NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	PRIMARY KEY(`brain_id`, `skill_name`),
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `symlink_custody` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`target` text NOT NULL,
	`disk_target` text NOT NULL,
	`disk_form` text NOT NULL,
	`disk_type` text,
	`inode` integer,
	`seq` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`),
	CONSTRAINT "symlink_custody_disk_form" CHECK("symlink_custody"."disk_form" IN ('symlink', 'junction', 'managed-copy')),
	CONSTRAINT "symlink_custody_disk_type" CHECK("symlink_custody"."disk_type" IS NULL OR "symlink_custody"."disk_type" IN ('dir', 'file'))
);
--> statement-breakpoint
CREATE TABLE `brain_settings` (
	`brain_id` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`brain_id`, `name`),
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `brain_opens` (
	`brain_id` text NOT NULL,
	`principal_id` text NOT NULL,
	`opened_at` integer NOT NULL,
	PRIMARY KEY(`brain_id`, `principal_id`),
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uploads_superseded_part_token_hash_unique` ON `uploads` (`superseded_part_token_hash`) WHERE "uploads"."superseded_part_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `brain_entitlements` (
	`singleton` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`entitlements_json` text NOT NULL,
	`fetched_at` integer NOT NULL,
	CONSTRAINT "brain_entitlements_singleton" CHECK("brain_entitlements"."singleton" = 'project')
);
--> statement-breakpoint
CREATE TABLE `local_branch_locks` (
	`binding_id` text PRIMARY KEY NOT NULL,
	`lock_json` text NOT NULL,
	FOREIGN KEY (`binding_id`) REFERENCES `local_projection_bindings`(`binding_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `stored_object_deletes` (
	`brain_id` text NOT NULL,
	`stored_key` text NOT NULL,
	`byte_length` integer NOT NULL,
	`created_at` integer NOT NULL,
	`retry_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	PRIMARY KEY(`brain_id`, `stored_key`),
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stored_object_deletes_byte_length" CHECK("stored_object_deletes"."byte_length" >= 0),
	CONSTRAINT "stored_object_deletes_attempts" CHECK("stored_object_deletes"."attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX `stored_object_deletes_retry` ON `stored_object_deletes` (`retry_at`);
--> statement-breakpoint
CREATE TABLE `local_byte_journal` (
	`journal_id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`deleted_at` integer,
	`origin_path` text NOT NULL,
	`stage` text NOT NULL,
	`stored_leaf` text NOT NULL,
	`source_identity` text,
	`restore_identity` text,
	`byte_length` integer DEFAULT 0 NOT NULL,
	`moved_at` integer NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "local_byte_journal_stage" CHECK("local_byte_journal"."stage" IN ('moving', 'held')),
	CONSTRAINT "local_byte_journal_return" CHECK("local_byte_journal"."restore_identity" IS NULL OR "local_byte_journal"."stage" = 'held'),
	CONSTRAINT "local_byte_journal_source" CHECK("local_byte_journal"."source_identity" IS NULL OR "local_byte_journal"."stage" = 'moving'),
	CONSTRAINT "local_byte_journal_bytes" CHECK("local_byte_journal"."byte_length" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `local_byte_journal_entry` ON `local_byte_journal` (`brain_id`,`asset_id`,`deleted_at`) WHERE "local_byte_journal"."deleted_at" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `local_byte_journal_pending` ON `local_byte_journal` (`brain_id`,`asset_id`) WHERE "local_byte_journal"."deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX `local_byte_journal_deleted` ON `local_byte_journal` (`brain_id`,`deleted_at`);
--> statement-breakpoint
CREATE TABLE `erased_items` (
	`record_id` integer PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`item_id` text NOT NULL,
	`kind` text NOT NULL,
	`path` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`deleted_by` text,
	`deleted_at` integer NOT NULL,
	`erased_at` integer NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "erased_items_kind" CHECK("erased_items"."kind" IN ('document', 'folder', 'asset'))
);
--> statement-breakpoint
CREATE INDEX `catalog_events_asset_idx` ON `catalog_events` (`asset_id`) WHERE "catalog_events"."asset_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `docs_brain_parent_name_live_unique` ON `docs` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE UNIQUE INDEX `docs_brain_parent_name_fold_live_unique` ON `docs` (`brain_id`,coalesce(`parent_folder_id`, '~root'),`name_fold`) WHERE `deleted_at` is null;
--> statement-breakpoint
CREATE TABLE `skill_baselines` (
	`capture_id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`subject_key` text NOT NULL,
	`path` text NOT NULL,
	`metadata` text NOT NULL,
	`bytes0` blob NOT NULL,
	`total_bytes` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `brains`(`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "skill_baselines_metadata" CHECK(length(CAST("skill_baselines"."metadata" AS BLOB)) <= 524288),
	CONSTRAINT "skill_baselines_metadata_json" CHECK(json_valid("skill_baselines"."metadata")),
	CONSTRAINT "skill_baselines_payload" CHECK(length("skill_baselines"."bytes0") <= 524288 AND "skill_baselines"."total_bytes" >= length("skill_baselines"."bytes0") AND "skill_baselines"."chunk_count" >= 1)
);
--> statement-breakpoint
CREATE TABLE `skill_baseline_chunks` (
	`capture_id` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`bytes` blob NOT NULL,
	PRIMARY KEY(`capture_id`, `chunk_index`),
	FOREIGN KEY (`capture_id`) REFERENCES `skill_baselines`(`capture_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "skill_baseline_chunks_payload" CHECK("skill_baseline_chunks"."chunk_index" >= 1 AND length("skill_baseline_chunks"."bytes") BETWEEN 1 AND 524288)
);
--> statement-breakpoint
CREATE INDEX `skill_baselines_subject_idx` ON `skill_baselines` (`brain_id`,`subject_key`,`created_at`);
--> statement-breakpoint
CREATE INDEX `uploads_request_by_principal` ON `uploads` (`brain_id`,`uploaded_by`,`request_id`,`created_at`,`upload_id`) WHERE "uploads"."request_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `uploads_started_by_principal` ON `uploads` (`brain_id`,`uploaded_by`,`created_at`,`upload_id`);
--> statement-breakpoint
CREATE INDEX `lg_doc_sort_path` ON `lg_doc` (`sort_path`);
--> statement-breakpoint
CREATE TABLE "doc_seal_attempts" (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`archive_timeline` text NOT NULL,
	`from_seq` integer NOT NULL,
	`through_seq` integer NOT NULL,
	`starts` integer DEFAULT 0 NOT NULL,
	`unfinished_starts` integer DEFAULT 0 NOT NULL,
	`planned_at` integer NOT NULL,
	`started_at` integer,
	PRIMARY KEY(`doc_id`, `epoch`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_seal_attempts_range" CHECK("from_seq" >= 1 AND "through_seq" >= "from_seq")
);
--> statement-breakpoint
CREATE INDEX `catalog_events_folder_idx` ON `catalog_events` (`folder_id`,`doc_id`,`asset_id`,`symlink_id`) WHERE "catalog_events"."folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `catalog_events_symlink_idx` ON `catalog_events` (`symlink_id`) WHERE "catalog_events"."symlink_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `assets_parent_idx` ON `assets` (`parent_folder_id`) WHERE "assets"."parent_folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `docs_parent_idx` ON `docs` (`parent_folder_id`) WHERE "docs"."parent_folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `folders_parent_idx` ON `folders` (`parent_folder_id`) WHERE "folders"."parent_folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `folders_deleted_at_idx` ON `folders` (`deleted_at`,`folder_id`) WHERE "folders"."deleted_at" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `symlinks_parent_idx` ON `symlinks` (`parent_folder_id`) WHERE "symlinks"."parent_folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `uploads_parent_idx` ON `uploads` (`parent_folder_id`) WHERE "uploads"."parent_folder_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "doc_updates" (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`bytes0` blob NOT NULL,
	`total_bytes` integer NOT NULL,
	`chunk_count` integer NOT NULL,
	`session` text NOT NULL,
	"brain_id" text NOT NULL,
	`actor_timestamp` integer NOT NULL,
	`summary` text,
	`principal_id` text, `actor_client_id` text, `actor_connection_type` text, `actor_session_id` text, `actor_session_name` text,
	PRIMARY KEY(`doc_id`, `epoch`, `seq`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`doc_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY ("brain_id") REFERENCES "brains"("brain_id") ON UPDATE no action ON DELETE no action,
	CONSTRAINT "doc_updates_metadata" CHECK(length(CAST("doc_updates"."doc_id" AS BLOB)) + length(CAST("doc_updates"."epoch" AS BLOB)) + length(CAST("doc_updates"."session" AS BLOB)) + length(CAST("doc_updates"."brain_id" AS BLOB)) + coalesce(length(CAST("doc_updates"."summary" AS BLOB)),0) <= 524288),
	CONSTRAINT "doc_updates_payload" CHECK(length("doc_updates"."bytes0") <= 524288 AND "doc_updates"."total_bytes" >= length("doc_updates"."bytes0") AND "doc_updates"."chunk_count" >= 1)
);
--> statement-breakpoint
CREATE TABLE "doc_update_chunks" (
	`doc_id` text NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`chunk_index` integer NOT NULL,
	`bytes` blob NOT NULL,
	PRIMARY KEY(`doc_id`, `epoch`, `seq`, `chunk_index`),
	FOREIGN KEY (`doc_id`,`epoch`,`seq`) REFERENCES "doc_updates"(`doc_id`,`epoch`,`seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "doc_update_chunks_payload" CHECK("doc_update_chunks"."chunk_index" >= 1 AND length("doc_update_chunks"."bytes") BETWEEN 1 AND 524288)
);
--> statement-breakpoint
CREATE VIEW local_projection_candidates AS
WITH RECURSIVE folder_paths(folder_id, path) AS (
  SELECT folder_id, name FROM folders WHERE parent_folder_id IS NULL
  UNION ALL
  SELECT f.folder_id, p.path || '/' || f.name
  FROM folders f JOIN folder_paths p ON f.parent_folder_id = p.folder_id
), document_heads AS (
  SELECT d.doc_id, d.brain_id, d.current_epoch AS epoch,
    COALESCE((SELECT MAX(u.seq) FROM doc_updates u WHERE u.doc_id = d.doc_id AND u.epoch = d.current_epoch), 0) AS seq,
    CASE WHEN d.parent_folder_id IS NULL THEN '' ELSE p.path || '/' END || d.name AS rel_path,
    d.deleted_at IS NOT NULL AS deleted
  FROM docs d LEFT JOIN folder_paths p ON d.parent_folder_id = p.folder_id
)
SELECT b.binding_id, b.generation, b.binding_epoch, h.doc_id, h.epoch, h.seq,
  CASE WHEN previous.rel_path = h.rel_path AND previous.deleted = h.deleted
    THEN previous.path_revision ELSE COALESCE(previous.path_revision, 0) + 1 END AS path_revision,
  h.rel_path, h.deleted
FROM document_heads h JOIN local_projection_bindings b ON b.brain_id = h.brain_id
LEFT JOIN local_projection_obligations previous ON previous.operation_id = (
  SELECT MAX(o.operation_id) FROM local_projection_obligations o
  WHERE o.binding_id = b.binding_id AND o.doc_id = h.doc_id
)
WHERE b.state <> 'preparing' AND (
  previous.operation_id IS NULL OR previous.generation <> b.generation OR
  previous.binding_epoch <> b.binding_epoch OR previous.epoch <> h.epoch OR
  previous.seq <> h.seq OR previous.rel_path <> h.rel_path OR previous.deleted <> h.deleted
);
--> statement-breakpoint
INSERT INTO "sqlite_sequence" ("name", "seq") VALUES ('local_projection_obligations', 0);
--> statement-breakpoint
INSERT INTO "directory_revisions" ("parent_folder_key", "revision", "child_count") VALUES ('~root', 0, 0);
