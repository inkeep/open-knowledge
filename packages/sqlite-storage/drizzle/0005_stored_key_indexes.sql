CREATE INDEX `asset_versions_stored_key` ON `asset_versions` (`stored_key`,`asset_id`);--> statement-breakpoint
CREATE INDEX `assets_stored_key_brain` ON `assets` (`stored_key`,`brain_id`);--> statement-breakpoint
CREATE INDEX `uploads_open_stored_key` ON `uploads` (`brain_id`,`state`,`stored_key`) WHERE "uploads"."state" IN ('uploading', 'unfinished');