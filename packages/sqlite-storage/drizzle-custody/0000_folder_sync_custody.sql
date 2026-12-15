CREATE TABLE `asset_alias` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`asset_id` text NOT NULL,
	`sha256` text NOT NULL,
	`inode` integer NOT NULL,
	`size` integer NOT NULL,
	`file_modified_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`)
);
--> statement-breakpoint
CREATE TABLE `asset_custody` (
	`workspace_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`sha256` text NOT NULL,
	`byte_length` integer NOT NULL,
	`inode` integer,
	`size` integer,
	`file_modified_at` integer,
	`seq` integer NOT NULL,
	`etag` text,
	`cloud_path` text,
	PRIMARY KEY(`workspace_id`, `asset_id`),
	CONSTRAINT "asset_custody_hints_together" CHECK(("asset_custody"."inode" IS NULL) = ("asset_custody"."size" IS NULL) AND ("asset_custody"."size" IS NULL) = ("asset_custody"."file_modified_at" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `idx_asset_custody_fold` ON `asset_custody` (`workspace_id`,`rel_path_fold`);--> statement-breakpoint
CREATE INDEX `idx_asset_custody_inode` ON `asset_custody` (`workspace_id`,`inode`);--> statement-breakpoint
CREATE INDEX `idx_asset_custody_sha256` ON `asset_custody` (`workspace_id`,`sha256`);--> statement-breakpoint
CREATE TABLE `asset_divergence` (
	`workspace_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`local_sha256` text NOT NULL,
	`sibling_rel_path` text NOT NULL,
	`cloud_sha256` text NOT NULL,
	`cause` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `asset_id`, `local_sha256`)
);
--> statement-breakpoint
CREATE TABLE `asset_drain_mark` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`inode` integer NOT NULL,
	`size` integer NOT NULL,
	`file_modified_at` integer NOT NULL,
	`marked_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`)
);
--> statement-breakpoint
CREATE TABLE `asset_hold` (
	`workspace_id` text NOT NULL,
	`subject` text NOT NULL,
	`rel_path` text NOT NULL,
	`reason` text NOT NULL,
	`fingerprint` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `subject`)
);
--> statement-breakpoint
CREATE TABLE `asset_link` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`doc_name` text NOT NULL,
	`created_at` integer NOT NULL,
	`local_fold` text NOT NULL,
	`local_path` text NOT NULL,
	`local_inode` integer,
	`local_size` integer,
	`local_file_modified_at` integer,
	`sha256` text NOT NULL,
	`fix_to` text,
	`fix_trigger` text,
	`removing` integer DEFAULT 0 NOT NULL,
	`page_id` text,
	`not_linked_since` integer,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`, `doc_name`),
	CONSTRAINT "asset_link_removing_flag" CHECK("asset_link"."removing" IN (0, 1)),
	CONSTRAINT "asset_link_fix_pair" CHECK(("asset_link"."fix_to" IS NULL) = ("asset_link"."fix_trigger" IS NULL)),
	CONSTRAINT "asset_link_local_hints_together" CHECK(("asset_link"."local_inode" IS NULL) = ("asset_link"."local_size" IS NULL) AND ("asset_link"."local_size" IS NULL) = ("asset_link"."local_file_modified_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE `asset_owed_end` (
	`workspace_id` text NOT NULL,
	`upload_id` text NOT NULL,
	`owner` text NOT NULL,
	`mode` text NOT NULL,
	`recorded_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `upload_id`),
	CONSTRAINT "asset_owed_end_mode" CHECK("asset_owed_end"."mode" IN ('abandon', 'discard'))
);
--> statement-breakpoint
CREATE TABLE `asset_upload` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`cloud_name` text NOT NULL,
	`replace_asset_id` text,
	`if_match` text,
	`supersedes` text,
	`idempotency_key` text NOT NULL,
	`upload_id` text,
	`mode` text,
	`part_size` integer,
	`part_count` integer,
	`part_sha256s` text NOT NULL,
	`sha256` text NOT NULL,
	`inode` integer NOT NULL,
	`size` integer NOT NULL,
	`file_modified_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`owner` text,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`),
	CONSTRAINT "asset_upload_replace_pair" CHECK(("asset_upload"."replace_asset_id" IS NULL) = ("asset_upload"."if_match" IS NULL)),
	CONSTRAINT "asset_upload_replace_or_supersede" CHECK("asset_upload"."replace_asset_id" IS NULL OR "asset_upload"."supersedes" IS NULL),
	CONSTRAINT "asset_upload_multipart_together" CHECK(("asset_upload"."upload_id" IS NULL) = ("asset_upload"."mode" IS NULL) AND ("asset_upload"."mode" IS NULL) = ("asset_upload"."part_size" IS NULL) AND ("asset_upload"."part_size" IS NULL) = ("asset_upload"."part_count" IS NULL))
);
--> statement-breakpoint
CREATE TABLE `asset_upload_limits` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`max_size` integer NOT NULL,
	`single_part_max_size` integer NOT NULL,
	`part_size` integer NOT NULL,
	`max_concurrent_parts` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `base_content` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`seq` integer NOT NULL,
	`base_bytes` blob NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_base_content_seq` ON `base_content` (`workspace_id`,`doc_id`,`seq`);--> statement-breakpoint
CREATE TABLE `binding_git_policy` (
	`workspace_id` text PRIMARY KEY,
	`policy_json` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "binding_git_policy_revision_positive" CHECK("binding_git_policy"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE `binding_local_step` (
	`workspace_id` text NOT NULL,
	`review_id` text NOT NULL,
	`step_id` text NOT NULL,
	`position` integer NOT NULL,
	`conflict_id` text NOT NULL,
	`kind` text NOT NULL,
	`descriptor` text NOT NULL,
	`phase` text NOT NULL,
	`witness` text,
	`reason` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `review_id`, `step_id`),
	CONSTRAINT "binding_local_step_kind" CHECK("binding_local_step"."kind" IN ('effect', 'complete')),
	CONSTRAINT "binding_local_step_phase" CHECK("binding_local_step"."phase" IN ('pending', 'witnessed', 'landed', 'done', 'refused', 'interrupted'))
);
--> statement-breakpoint
CREATE TABLE `binding_review` (
	`workspace_id` text NOT NULL,
	`revision` text NOT NULL,
	`review_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`policy_version` integer NOT NULL,
	`snapshot` text NOT NULL,
	`created_at` integer NOT NULL,
	`is_current` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `revision`),
	CONSTRAINT "binding_review_sequence_nonnegative" CHECK("binding_review"."sequence" >= 0),
	CONSTRAINT "binding_review_is_current_flag" CHECK("binding_review"."is_current" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_binding_review_current` ON `binding_review` (`workspace_id`) WHERE "binding_review"."is_current" = 1;--> statement-breakpoint
CREATE TABLE `binding_review_state` (
	`workspace_id` text PRIMARY KEY,
	`next_sequence` integer DEFAULT 1 NOT NULL,
	`inventory_established` integer DEFAULT 0 NOT NULL,
	`kept_paused_revision` text,
	`kept_paused_at` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "binding_review_state_next_sequence_positive" CHECK("binding_review_state"."next_sequence" >= 1),
	CONSTRAINT "binding_review_state_inventory_established_flag" CHECK("binding_review_state"."inventory_established" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `binding_safety` (
	`workspace_id` text PRIMARY KEY,
	`schema_version` integer NOT NULL,
	`binding_id` text NOT NULL,
	`server_url` text,
	`principal_id` text,
	`root_path` text,
	`root_identity` text,
	`coverage_revision` integer DEFAULT 0 NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`rescan_required` integer DEFAULT 0 NOT NULL,
	`replacement_restore` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "binding_safety_generation_nonnegative" CHECK("binding_safety"."generation" >= 0),
	CONSTRAINT "binding_safety_rescan_required_flag" CHECK("binding_safety"."rescan_required" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `binding_safety_hold` (
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`detail` text NOT NULL,
	`held_since` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `kind`)
);
--> statement-breakpoint
CREATE TABLE `binding_staged_choice` (
	`workspace_id` text NOT NULL,
	`conflict_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`conflict_revision` text NOT NULL,
	`strategy` text NOT NULL,
	`local_presence` text NOT NULL,
	`cloud_guard` text NOT NULL,
	`cloud_digest` text,
	`manual_content` text,
	`manual_digest` text,
	`copy_path` text,
	`copy_guard` text,
	`staged_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `conflict_id`),
	CONSTRAINT "binding_staged_choice_strategy" CHECK("binding_staged_choice"."strategy" IN ('mine', 'cloud', 'both', 'content'))
);
--> statement-breakpoint
CREATE TABLE `binding_unacked_push` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`fenced` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`),
	CONSTRAINT "binding_unacked_push_fenced_flag" CHECK("binding_unacked_push"."fenced" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `conflict_record` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`reason` text NOT NULL,
	`base_text` text NOT NULL,
	`ours_text` text NOT NULL,
	`theirs_text` text NOT NULL,
	`created_seq` integer,
	`resolved_at` integer
);
--> statement-breakpoint
CREATE TABLE `doc_mapping` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`inode` integer,
	`size` integer,
	`file_modified_at` integer,
	`content_hash` text,
	`remote_revision` text,
	`seq` integer NOT NULL,
	`file_identity` text,
	`rel_path_fold` text,
	`executable` integer DEFAULT false NOT NULL,
	`file_birth` text,
	PRIMARY KEY(`workspace_id`, `doc_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_doc_mapping_path` ON `doc_mapping` (`workspace_id`,`rel_path`);--> statement-breakpoint
CREATE INDEX `idx_doc_mapping_path_fold` ON `doc_mapping` (`workspace_id`,`rel_path_fold`);--> statement-breakpoint
CREATE INDEX `idx_doc_mapping_inode` ON `doc_mapping` (`workspace_id`,`inode`);--> statement-breakpoint
CREATE INDEX `idx_doc_mapping_content_hash` ON `doc_mapping` (`workspace_id`,`content_hash`);--> statement-breakpoint
CREATE TABLE `doc_status` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`incident_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`reason` text NOT NULL,
	`owner` text NOT NULL,
	`shape` text,
	`detail` text,
	`attempts` integer NOT NULL,
	`first_seen_at` integer NOT NULL,
	`next_retry_at` integer,
	`origin` text,
	PRIMARY KEY(`workspace_id`, `doc_id`)
);
--> statement-breakpoint
CREATE TABLE `echo_marker` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`content_hash` text NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`, `rel_path`)
);
--> statement-breakpoint
CREATE TABLE `folder_sync_batch` (
	`workspace_id` text NOT NULL,
	`batch_key` text NOT NULL,
	`origin` text NOT NULL,
	`review_id` text NOT NULL,
	`review_revision` integer NOT NULL,
	`safety_generation` integer NOT NULL,
	`policy_version` integer NOT NULL,
	`idempotency_key` text NOT NULL,
	`binding_id` text NOT NULL,
	`incarnation_id` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`operation_count` integer NOT NULL,
	`batch_id` text,
	`sequence` integer,
	`state` text NOT NULL,
	`interrupted` integer DEFAULT 0 NOT NULL,
	`summary_digest` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `batch_key`),
	CONSTRAINT "folder_sync_batch_origin" CHECK("folder_sync_batch"."origin" IN ('approved', 'automatic')),
	CONSTRAINT "folder_sync_batch_operation_count_positive" CHECK("folder_sync_batch"."operation_count" > 0),
	CONSTRAINT "folder_sync_batch_state" CHECK("folder_sync_batch"."state" IN ('intent', 'open', 'terminal', 'acknowledged')),
	CONSTRAINT "folder_sync_batch_interrupted_flag" CHECK("folder_sync_batch"."interrupted" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `folder_sync_binding` (
	`workspace_id` text PRIMARY KEY,
	`client_binding_id` text NOT NULL,
	`binding_id` text,
	`incarnation_id` text,
	`replaces` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `folder_sync_operation` (
	`workspace_id` text NOT NULL,
	`batch_key` text NOT NULL,
	`position` integer NOT NULL,
	`operation_id` text NOT NULL,
	`kind` text NOT NULL,
	`descriptor` text NOT NULL,
	`operation_hash` text NOT NULL,
	`source_path` text,
	`remote` text DEFAULT 'unsent' NOT NULL,
	`attempted` integer DEFAULT 0 NOT NULL,
	`receipt` text,
	`refusal_reason` text,
	`upload_id` text,
	`upload_parts` integer,
	`upload_etag` text,
	`local_phase` text DEFAULT 'pending' NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `batch_key`, `position`),
	CONSTRAINT "folder_sync_operation_remote" CHECK("folder_sync_operation"."remote" IN ('unsent', 'sent', 'applied', 'refused')),
	CONSTRAINT "folder_sync_operation_attempted_flag" CHECK("folder_sync_operation"."attempted" IN (0, 1)),
	CONSTRAINT "folder_sync_operation_local_phase" CHECK("folder_sync_operation"."local_phase" IN ('pending', 'done', 'retained', 'not-required'))
);
--> statement-breakpoint
CREATE INDEX `idx_folder_sync_operation_upload` ON `folder_sync_operation` (`workspace_id`,`upload_id`);--> statement-breakpoint
CREATE TABLE `incident_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`incident_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`reason` text NOT NULL,
	`owner` text NOT NULL,
	`outcome` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`resolved_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notice` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text,
	`actor` text NOT NULL,
	`reason` text NOT NULL,
	`detail` text,
	`created_seq` integer
);
--> statement-breakpoint
CREATE TABLE `page_demotion` (
	`workspace_id` text NOT NULL,
	`rel_path_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path_fold`)
);
--> statement-breakpoint
CREATE TABLE `pending_op` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`op_id` text NOT NULL,
	`seq` integer NOT NULL,
	`payload` blob NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`, `op_id`)
);
--> statement-breakpoint
CREATE TABLE `quarantine` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`reason` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`)
);
--> statement-breakpoint
CREATE TABLE `recovery_episode` (
	`incident_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`account_id` text,
	`binding_id` text,
	`evidence` text NOT NULL,
	`origin` text NOT NULL,
	`trigger` text,
	`lifecycle` text NOT NULL,
	`stage` text NOT NULL,
	`attempts` integer NOT NULL,
	`started_at` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	`next_due_at` integer,
	`replacement_id` text,
	`outcome` text,
	`checkpoint_refs` text NOT NULL,
	CONSTRAINT "recovery_attempts_nonnegative" CHECK("recovery_episode"."attempts" >= 0),
	CONSTRAINT "recovery_origin" CHECK("recovery_episode"."origin" IN ('original', 'observed-system', 'observed-user', 'legacy-system', 'legacy-user', 'legacy-unknown')),
	CONSTRAINT "recovery_lifecycle" CHECK("recovery_episode"."lifecycle" IN ('scheduled', 'running', 'exhausted', 'blocked', 'completed')),
	CONSTRAINT "recovery_unknown_held" CHECK("recovery_episode"."origin" != 'legacy-unknown' OR ("recovery_episode"."lifecycle" IN ('blocked', 'completed') AND "recovery_episode"."next_due_at" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_recovery_active_subject` ON `recovery_episode` (`workspace_id`,`doc_id`) WHERE "recovery_episode"."lifecycle" != 'completed';--> statement-breakpoint
CREATE TABLE `recovery_operation` (
	`operation_id` text PRIMARY KEY NOT NULL,
	`incident_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`account_id` text NOT NULL,
	`binding_id` text NOT NULL,
	`origin` text NOT NULL,
	`started_at` integer NOT NULL,
	`completed_at` integer,
	`outcome` text,
	CONSTRAINT "recovery_operation_completion" CHECK(("recovery_operation"."completed_at" IS NULL) = ("recovery_operation"."outcome" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `idx_recovery_operation_episode` ON `recovery_operation` (`incident_id`);--> statement-breakpoint
CREATE TABLE `recovery_version` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`content_hash` text NOT NULL,
	`bytes` blob NOT NULL,
	`reason` text NOT NULL,
	`observed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recovery_version_workspace_id_doc_id_rel_path_content_hash_reason_unique` ON `recovery_version` (`workspace_id`,`doc_id`,`rel_path`,`content_hash`,`reason`);--> statement-breakpoint
CREATE TABLE `replica` (
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`seq` integer NOT NULL,
	`update_bytes` blob NOT NULL,
	PRIMARY KEY(`workspace_id`, `doc_id`)
);
--> statement-breakpoint
CREATE TABLE `staging_copy` (
	`workspace_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`run_id` text NOT NULL,
	`inode` integer,
	`recorded_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `rel_path`)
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
CREATE TABLE `tombstone` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`doc_id` text NOT NULL,
	`rel_path` text NOT NULL,
	`content_hash` text NOT NULL,
	`created_seq` integer NOT NULL,
	`consumed_at` integer
);
