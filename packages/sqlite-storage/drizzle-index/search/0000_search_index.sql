CREATE TABLE `assets` (
	`asset_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`ext` text NOT NULL,
	`deleted_at` integer,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `assets_parent` ON `assets` (`parent_folder_id`);--> statement-breakpoint
CREATE TABLE `doc_md_chunks` (
	`chunk_id` integer PRIMARY KEY NOT NULL,
	`doc_id` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`md_text` text NOT NULL,
	`overlap` text DEFAULT '' NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `doc_md_chunks_doc_index` ON `doc_md_chunks` (`doc_id`,`chunk_index`);--> statement-breakpoint
CREATE TABLE `doc_md_heads` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`total_bytes` integer NOT NULL,
	`chunk_count` integer NOT NULL
);--> statement-breakpoint
CREATE TABLE `docs` (
	`doc_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`deleted_at` integer,
	`current_epoch` text NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `docs_parent` ON `docs` (`parent_folder_id`);--> statement-breakpoint
CREATE TABLE `folders` (
	`folder_id` text PRIMARY KEY NOT NULL,
	"brain_id" text NOT NULL,
	`parent_folder_id` text,
	`name` text NOT NULL,
	`deleted_at` integer,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `folders_parent` ON `folders` (`parent_folder_id`);--> statement-breakpoint
CREATE TABLE "brain_index_state" (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	"brain_id" text NOT NULL,
	`role` text NOT NULL,
	`gen` integer NOT NULL,
	`role_revision` integer NOT NULL,
	`feed_id` text,
	`cursor` integer DEFAULT 0 NOT NULL,
	`head` integer DEFAULT 0 NOT NULL,
	`built` integer DEFAULT 0 NOT NULL,
	`resyncs` integer DEFAULT 0 NOT NULL,
	`last_pull_at` integer,
	`last_resync_reason` text,
	`waiting_reason` text,
	`reconcile_kind` text DEFAULT 'asset' NOT NULL,
	`reconcile_id` text DEFAULT '' NOT NULL,
	`reconciled_at` integer,
	`failed_passes` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "project_index_state_singleton" CHECK("brain_index_state"."id" = 1)
);--> statement-breakpoint
CREATE TABLE "brain_index_target" (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`feed_id` text,
	`through_pos` integer,
	`due_at` integer,
	CONSTRAINT "project_index_target_singleton" CHECK("brain_index_target"."id" = 1)
);--> statement-breakpoint
CREATE TABLE `search_documents` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`title` text NOT NULL
);--> statement-breakpoint
CREATE TABLE `search_name_deletions` (
	`deletion` text NOT NULL,
	`term` text NOT NULL,
	`doc_id` text NOT NULL,
	PRIMARY KEY(`deletion`, `term`, `doc_id`)
);--> statement-breakpoint
CREATE INDEX `search_name_deletions_doc` ON `search_name_deletions` (`doc_id`);--> statement-breakpoint
CREATE VIRTUAL TABLE search_fts USING fts5(md_text, overlap, content='doc_md_chunks', content_rowid='chunk_id', tokenize='unicode61');--> statement-breakpoint
CREATE VIRTUAL TABLE search_trigram USING fts5(md_text, overlap, content='doc_md_chunks', content_rowid='chunk_id', tokenize='trigram', detail='none');--> statement-breakpoint
INSERT INTO brain_index_target (id) VALUES (1);
