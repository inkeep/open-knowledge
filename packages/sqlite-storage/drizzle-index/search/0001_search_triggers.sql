CREATE TRIGGER search_names_delete BEFORE DELETE ON docs BEGIN
DELETE FROM search_name_deletions WHERE doc_id=old.doc_id;
END;
--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_insert AFTER INSERT ON doc_md_chunks BEGIN
  INSERT INTO search_fts(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
  INSERT INTO search_trigram(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
END;
--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_delete AFTER DELETE ON doc_md_chunks BEGIN
  INSERT INTO search_fts(search_fts,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_trigram(search_trigram,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
END;
--> statement-breakpoint
CREATE TRIGGER doc_md_chunks_search_update AFTER UPDATE ON doc_md_chunks BEGIN
  INSERT INTO search_fts(search_fts,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_fts(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
  INSERT INTO search_trigram(search_trigram,rowid,md_text,overlap) VALUES('delete',old.chunk_id,old.md_text,old.overlap);
  INSERT INTO search_trigram(rowid,md_text,overlap) VALUES(new.chunk_id,new.md_text,new.overlap);
END;
--> statement-breakpoint
CREATE TRIGGER search_names_insert AFTER INSERT ON docs BEGIN
INSERT OR IGNORE INTO search_name_deletions(deletion,term,doc_id)
WITH RECURSIVE words(doc_id,rest,term) AS (
  SELECT doc_id,lower(replace(replace(replace(replace(name,'-',' '),'_',' '),'.',' '),'/',' '))||' ',''
  FROM (SELECT new.doc_id AS doc_id,substr(new.name,1,length(new.name)-CASE WHEN new.name GLOB '*.mdx' THEN 4 WHEN new.name GLOB '*.md' THEN 3 ELSE 0 END) AS name)
  UNION ALL SELECT doc_id,substr(rest,instr(rest,' ')+1),substr(rest,1,instr(rest,' ')-1)
  FROM words WHERE rest<>''
), positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n<64)
SELECT DISTINCT CASE WHEN n=0 THEN term ELSE substr(term,1,n-1)||substr(term,n+1) END,term,doc_id
FROM words JOIN positions ON n<=length(term)
WHERE length(term) BETWEEN 3 AND 64 AND term NOT GLOB '*[^a-z]*';
END;
--> statement-breakpoint
CREATE TRIGGER search_names_update AFTER UPDATE OF name ON docs WHEN old.name IS NOT new.name BEGIN
DELETE FROM search_name_deletions WHERE doc_id=new.doc_id;
INSERT OR IGNORE INTO search_name_deletions(deletion,term,doc_id)
WITH RECURSIVE words(doc_id,rest,term) AS (
  SELECT doc_id,lower(replace(replace(replace(replace(name,'-',' '),'_',' '),'.',' '),'/',' '))||' ',''
  FROM (SELECT new.doc_id AS doc_id,substr(new.name,1,length(new.name)-CASE WHEN new.name GLOB '*.mdx' THEN 4 WHEN new.name GLOB '*.md' THEN 3 ELSE 0 END) AS name)
  UNION ALL SELECT doc_id,substr(rest,instr(rest,' ')+1),substr(rest,1,instr(rest,' ')-1)
  FROM words WHERE rest<>''
), positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n<64)
SELECT DISTINCT CASE WHEN n=0 THEN term ELSE substr(term,1,n-1)||substr(term,n+1) END,term,doc_id
FROM words JOIN positions ON n<=length(term)
WHERE length(term) BETWEEN 3 AND 64 AND term NOT GLOB '*[^a-z]*';
END;
