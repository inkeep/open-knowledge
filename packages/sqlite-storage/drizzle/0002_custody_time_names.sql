ALTER TABLE `asset_alias` RENAME COLUMN `mtime_ms` TO `file_modified_at`;--> statement-breakpoint
ALTER TABLE `asset_divergence` RENAME COLUMN `created_ms` TO `created_at`;--> statement-breakpoint
ALTER TABLE `doc_mapping` RENAME COLUMN `mtime_ms` TO `file_modified_at`;--> statement-breakpoint
ALTER TABLE `doc_status` RENAME COLUMN `first_seen_ms` TO `first_seen_at`;--> statement-breakpoint
ALTER TABLE `doc_status` RENAME COLUMN `next_retry_at_ms` TO `next_retry_at`;--> statement-breakpoint
ALTER TABLE `incident_history` RENAME COLUMN `first_seen_ms` TO `first_seen_at`;--> statement-breakpoint
ALTER TABLE `incident_history` RENAME COLUMN `resolved_at_ms` TO `resolved_at`;--> statement-breakpoint
ALTER TABLE `page_demotion` RENAME COLUMN `created_ms` TO `created_at`;--> statement-breakpoint
ALTER TABLE `asset_custody` RENAME COLUMN `mtime_ms` TO `file_modified_at`;--> statement-breakpoint
ALTER TABLE `asset_link` RENAME COLUMN `created_ms` TO `created_at`;--> statement-breakpoint
ALTER TABLE `asset_link` RENAME COLUMN `local_mtime_ms` TO `local_file_modified_at`;--> statement-breakpoint
ALTER TABLE `asset_link` RENAME COLUMN `not_linked_since_ms` TO `not_linked_since`;