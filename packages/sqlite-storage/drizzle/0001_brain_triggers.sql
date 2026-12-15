CREATE TRIGGER doc_log_state_seal_due_update
AFTER UPDATE OF pending_bytes, pending_since, last_edit_at, seal_retry_at, block_cause ON doc_log_state
WHEN EXISTS (SELECT 1 FROM seal_thresholds WHERE id = 1) BEGIN
  UPDATE doc_log_state SET seal_due_at = (
    SELECT CASE WHEN NEW.pending_since IS NOT NULL AND NEW.block_cause IS NULL
                 AND EXISTS (SELECT 1 FROM docs d
                              WHERE d.doc_id = NEW.doc_id AND d.current_epoch = NEW.epoch AND d.deleted_at IS NULL)
           THEN MAX(CASE WHEN NEW.pending_bytes >= t.pending_bytes THEN NEW.pending_since
                         WHEN NEW.pending_bytes >= t.idle_min_bytes
                           THEN MIN(NEW.last_edit_at + t.idle_ms, NEW.pending_since + t.max_wait_ms)
                         ELSE NEW.pending_since + t.max_wait_ms END,
                    COALESCE(NEW.seal_retry_at, 0))
           END
      FROM seal_thresholds t WHERE t.id = 1)
   WHERE doc_id = NEW.doc_id AND epoch = NEW.epoch;
END;
--> statement-breakpoint
CREATE TRIGGER doc_log_state_seal_due_insert AFTER INSERT ON doc_log_state
WHEN EXISTS (SELECT 1 FROM seal_thresholds WHERE id = 1) BEGIN
  UPDATE doc_log_state SET seal_retry_at = NEW.seal_retry_at WHERE doc_id = NEW.doc_id AND epoch = NEW.epoch;
END;
--> statement-breakpoint
CREATE TRIGGER doc_log_state_seal_due_doc_change AFTER UPDATE OF current_epoch, deleted_at ON docs
WHEN EXISTS (SELECT 1 FROM seal_thresholds WHERE id = 1) BEGIN
  UPDATE doc_log_state SET seal_retry_at = seal_retry_at WHERE doc_id = NEW.doc_id;
END;
--> statement-breakpoint
CREATE TRIGGER docs_restore_refused_after_cleanup
BEFORE UPDATE OF deleted_at ON docs
WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM doc_cleanup WHERE doc_id = NEW.doc_id)
BEGIN
  SELECT RAISE(ABORT, 'doc_cleanup_restore_refused');
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_asset_delete AFTER DELETE ON assets
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'asset', OLD.asset_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 1
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_asset_insert AFTER INSERT ON assets
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'asset', NEW.asset_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_asset_update AFTER UPDATE OF name, parent_folder_id, ext, deleted_at, updated_at, sha256, digest_kind, part_size, stored_key, byte_length, content_type, executable, scan_verdict, content_modified_at ON assets
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'asset', NEW.asset_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_delivery_state_insert
AFTER INSERT ON brain_feed_state
BEGIN
  INSERT INTO brain_feed_deliveries (consumer, feed_id, through_pos, retry_at, revision)
  SELECT name, NEW.feed_id, NEW.head_pos, MAX(next_delivery_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)), 1
  FROM brain_feed_subscriptions WHERE true
  ON CONFLICT(consumer) DO UPDATE SET feed_id = excluded.feed_id,
    through_pos = excluded.through_pos, retry_at = MIN(brain_feed_deliveries.retry_at, excluded.retry_at),
    revision = brain_feed_deliveries.revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_delivery_state_update
AFTER UPDATE OF feed_id, head_pos, enabled, suspended, backfill_complete ON brain_feed_state
WHEN NEW.feed_id <> OLD.feed_id OR NEW.head_pos <> OLD.head_pos
  OR NEW.enabled <> OLD.enabled OR NEW.suspended <> OLD.suspended
  OR NEW.backfill_complete <> OLD.backfill_complete
BEGIN
  INSERT INTO brain_feed_deliveries (consumer, feed_id, through_pos, retry_at, revision)
  SELECT name, NEW.feed_id, NEW.head_pos, MAX(next_delivery_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)), 1
  FROM brain_feed_subscriptions WHERE true
  ON CONFLICT(consumer) DO UPDATE SET feed_id = excluded.feed_id,
    through_pos = excluded.through_pos, retry_at = MIN(brain_feed_deliveries.retry_at, excluded.retry_at),
    revision = brain_feed_deliveries.revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_delivery_subscribe
AFTER INSERT ON brain_feed_subscriptions
BEGIN
  INSERT INTO brain_feed_deliveries (consumer, feed_id, through_pos, retry_at)
  SELECT NEW.name, feed_id, head_pos, MAX(NEW.next_delivery_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
  FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_doc_delete AFTER DELETE ON docs
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', OLD.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 1
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_doc_insert AFTER INSERT ON docs
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_folder_delete AFTER DELETE ON folders
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'folder', OLD.folder_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 1
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_folder_insert AFTER INSERT ON folders
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'folder', NEW.folder_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_folder_update AFTER UPDATE OF name, parent_folder_id, deleted_at, updated_at ON folders
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'folder', NEW.folder_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_log_head_insert AFTER INSERT ON doc_log_state
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_log_head_update AFTER UPDATE OF head_seq ON doc_log_state
WHEN NEW.head_seq <> OLD.head_seq AND EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_mirror_delete AFTER DELETE ON doc_md_heads
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', OLD.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_mirror_insert AFTER INSERT ON doc_md_heads
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_mirror_update AFTER UPDATE OF epoch, seq ON doc_md_heads
WHEN (NEW.epoch <> OLD.epoch OR NEW.seq <> OLD.seq) AND EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_symlink_delete AFTER DELETE ON symlinks
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'symlink', OLD.symlink_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 1
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_symlink_insert AFTER INSERT ON symlinks
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'symlink', NEW.symlink_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_symlink_update AFTER UPDATE OF name, parent_folder_id, target, target_kind, deleted_at, updated_at ON symlinks
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'symlink', NEW.symlink_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER brain_feed_doc_update AFTER UPDATE OF name, parent_folder_id, current_epoch, deleted_at, updated_at ON docs
WHEN EXISTS (SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0) BEGIN
  UPDATE brain_feed_state SET head_pos = head_pos + 1 WHERE id = 1;
  INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
  SELECT 'doc', NEW.doc_id, head_pos, CAST(unixepoch('subsec') * 1000 AS INTEGER), 0
    FROM brain_feed_state WHERE id = 1
  ON CONFLICT(kind, entity_id) DO UPDATE SET
    feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = excluded.deleted;
END;
--> statement-breakpoint
CREATE TRIGGER lg_doc_sort_path_insert AFTER INSERT ON lg_doc BEGIN
UPDATE lg_doc SET sort_path = new.name || coalesce((SELECT CASE WHEN docs.name GLOB '*.mdx' THEN '.mdx' WHEN docs.name GLOB '*.md' THEN '.md' ELSE '' END FROM docs WHERE docs.doc_id = new.doc_id), '') WHERE id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER lg_doc_sort_path_rename AFTER UPDATE OF name ON lg_doc BEGIN
UPDATE lg_doc SET sort_path = new.name || coalesce((SELECT CASE WHEN docs.name GLOB '*.mdx' THEN '.mdx' WHEN docs.name GLOB '*.md' THEN '.md' ELSE '' END FROM docs WHERE docs.doc_id = new.doc_id), '') WHERE id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER local_projection_binding_change
AFTER UPDATE OF generation, binding_epoch, state ON local_projection_bindings BEGIN
  INSERT INTO local_projection_obligations
    (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
  SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
  FROM local_projection_candidates WHERE binding_id = NEW.binding_id;
END;
--> statement-breakpoint
CREATE TRIGGER local_projection_content
AFTER INSERT ON doc_updates
WHEN EXISTS (SELECT 1 FROM local_projection_bindings)
BEGIN
  INSERT INTO local_projection_obligations
    (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
  SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
  FROM local_projection_candidates WHERE doc_id = NEW.doc_id;
END;
--> statement-breakpoint
CREATE TRIGGER local_projection_create
AFTER INSERT ON docs
WHEN EXISTS (SELECT 1 FROM local_projection_bindings)
BEGIN
  INSERT INTO local_projection_obligations
    (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
  SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
  FROM local_projection_candidates WHERE doc_id = NEW.doc_id;
END;
--> statement-breakpoint
CREATE TRIGGER local_projection_folder_change
AFTER UPDATE OF name, parent_folder_id, deleted_at ON folders
WHEN EXISTS (SELECT 1 FROM local_projection_bindings)
BEGIN
  INSERT INTO local_projection_obligations
    (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
  SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
  FROM local_projection_candidates WHERE binding_id IN (
    SELECT binding_id FROM local_projection_bindings WHERE brain_id = NEW.brain_id
  );
END;
--> statement-breakpoint
CREATE TRIGGER local_projection_doc_change
AFTER UPDATE OF name, parent_folder_id, current_epoch, deleted_at ON docs
WHEN EXISTS (SELECT 1 FROM local_projection_bindings)
BEGIN
  INSERT INTO local_projection_obligations
    (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
  SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
  FROM local_projection_candidates WHERE doc_id = NEW.doc_id;
END;
