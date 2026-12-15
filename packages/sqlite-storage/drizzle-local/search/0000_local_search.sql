CREATE TABLE `search_documents` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`seq` integer NOT NULL,
	`title` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `search_name_deletions` (
	`deletion` text NOT NULL,
	`term` text NOT NULL,
	`doc_id` text NOT NULL,
	PRIMARY KEY(`deletion`, `term`, `doc_id`)
);
--> statement-breakpoint
CREATE INDEX `search_name_deletions_doc` ON `search_name_deletions` (`doc_id`);--> statement-breakpoint
CREATE VIRTUAL TABLE search_fts USING fts5(md_text, overlap, content='doc_md_chunks', content_rowid='chunk_id', tokenize='unicode61');--> statement-breakpoint
CREATE VIRTUAL TABLE search_trigram USING fts5(md_text, overlap, content='doc_md_chunks', content_rowid='chunk_id', tokenize='trigram', detail='none');--> statement-breakpoint
CREATE TRIGGER search_names_insert AFTER INSERT ON docs BEGIN
INSERT OR IGNORE INTO search_name_deletions(deletion,term,doc_id)
WITH RECURSIVE words(doc_id,rest,term) AS (
  SELECT doc_id,lower(replace(replace(replace(replace(name,'-',' '),'_',' '),'.',' '),'/',' '))||' ',''
  FROM (SELECT new.doc_id AS doc_id,new.name AS name)
  UNION ALL SELECT doc_id,substr(rest,instr(rest,' ')+1),substr(rest,1,instr(rest,' ')-1)
  FROM words WHERE rest<>''
), positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n<64)
SELECT DISTINCT CASE WHEN n=0 THEN term ELSE substr(term,1,n-1)||substr(term,n+1) END,term,doc_id
FROM words JOIN positions ON n<=length(term)
WHERE length(term) BETWEEN 3 AND 64 AND term NOT GLOB '*[^a-z]*';
END;--> statement-breakpoint
CREATE TRIGGER search_names_update AFTER UPDATE OF name ON docs WHEN old.name IS NOT new.name BEGIN
DELETE FROM search_name_deletions WHERE doc_id=new.doc_id;
INSERT OR IGNORE INTO search_name_deletions(deletion,term,doc_id)
WITH RECURSIVE words(doc_id,rest,term) AS (
  SELECT doc_id,lower(replace(replace(replace(replace(name,'-',' '),'_',' '),'.',' '),'/',' '))||' ',''
  FROM (SELECT new.doc_id AS doc_id,new.name AS name)
  UNION ALL SELECT doc_id,substr(rest,instr(rest,' ')+1),substr(rest,1,instr(rest,' ')-1)
  FROM words WHERE rest<>''
), positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n<64)
SELECT DISTINCT CASE WHEN n=0 THEN term ELSE substr(term,1,n-1)||substr(term,n+1) END,term,doc_id
FROM words JOIN positions ON n<=length(term)
WHERE length(term) BETWEEN 3 AND 64 AND term NOT GLOB '*[^a-z]*';
END;--> statement-breakpoint
CREATE TRIGGER search_names_delete BEFORE DELETE ON docs BEGIN
DELETE FROM search_name_deletions WHERE doc_id=old.doc_id;
END;--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_insert AFTER INSERT ON doc_md_chunks BEGIN
  INSERT INTO search_fts(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
  INSERT INTO search_trigram(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
END;--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_delete AFTER DELETE ON doc_md_chunks BEGIN
  INSERT INTO search_fts(search_fts,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_trigram(search_trigram,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
END;--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_update AFTER UPDATE ON doc_md_chunks BEGIN
  INSERT INTO search_fts(search_fts,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_fts(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
  INSERT INTO search_trigram(search_trigram,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_trigram(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
END;--> statement-breakpoint
INSERT INTO search_fts(search_fts) VALUES('rebuild');--> statement-breakpoint
INSERT INTO search_trigram(search_trigram) VALUES('rebuild');--> statement-breakpoint
INSERT OR IGNORE INTO search_name_deletions(deletion,term,doc_id)
WITH RECURSIVE words(doc_id,rest,term) AS (
  SELECT doc_id,lower(replace(replace(replace(replace(name,'-',' '),'_',' '),'.',' '),'/',' '))||' ',''
  FROM docs
  UNION ALL SELECT doc_id,substr(rest,instr(rest,' ')+1),substr(rest,1,instr(rest,' ')-1)
  FROM words WHERE rest<>''
), positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n<64)
SELECT DISTINCT CASE WHEN n=0 THEN term ELSE substr(term,1,n-1)||substr(term,n+1) END,term,doc_id
FROM words JOIN positions ON n<=length(term)
WHERE length(term) BETWEEN 3 AND 64 AND term NOT GLOB '*[^a-z]*';--> statement-breakpoint
INSERT INTO search_jobs(doc_id,epoch,through_seq,generation,available_at,deadline,attempts)
SELECT d.doc_id,d.current_epoch,s.head_seq,lower(hex(randomblob(16))),CAST(unixepoch('subsec') * 1000 AS INTEGER),CAST(unixepoch('subsec') * 1000 AS INTEGER),0
FROM docs d JOIN doc_log_state s ON s.doc_id=d.doc_id AND s.epoch=d.current_epoch
WHERE d.deleted_at IS NULL AND s.head_seq>0
ON CONFLICT(doc_id) DO NOTHING;--> statement-breakpoint
UPDATE projects SET search_initialized=0;
