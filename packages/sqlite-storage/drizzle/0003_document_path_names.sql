UPDATE `catalog_events` SET `from_name` = `from_name` || (SELECT CASE WHEN lower(d.`name`) GLOB '*.mdx' THEN substr(d.`name`, -4) WHEN lower(d.`name`) GLOB '*.md' THEN substr(d.`name`, -3) ELSE '' END FROM `docs` d WHERE d.`doc_id` = `catalog_events`.`doc_id`), `to_name` = `to_name` || (SELECT CASE WHEN lower(d.`name`) GLOB '*.mdx' THEN substr(d.`name`, -4) WHEN lower(d.`name`) GLOB '*.md' THEN substr(d.`name`, -3) ELSE '' END FROM `docs` d WHERE d.`doc_id` = `catalog_events`.`doc_id`) WHERE `doc_id` IS NOT NULL AND EXISTS (SELECT 1 FROM `docs` d WHERE d.`doc_id` = `catalog_events`.`doc_id`);--> statement-breakpoint
DELETE FROM `removed_docs_journal`;--> statement-breakpoint
UPDATE asset_link SET doc_name = '//unresolved/' || doc_name;--> statement-breakpoint
WITH pages AS (
  SELECT workspace_id, rel_path,
    CASE
      WHEN lower(substr(rel_path, -4)) = '.mdx' THEN substr(rel_path, 1, length(rel_path) - 4)
      WHEN lower(substr(rel_path, -3)) = '.md' THEN substr(rel_path, 1, length(rel_path) - 3)
    END AS stem
  FROM doc_mapping
), spellings AS (
  SELECT workspace_id, rel_path AS name, rel_path FROM pages
  UNION ALL
  SELECT workspace_id, stem, rel_path FROM pages WHERE stem IS NOT NULL
  UNION ALL
  SELECT workspace_id, stem || '.md', rel_path FROM pages WHERE stem IS NOT NULL
), by_name AS (
  SELECT workspace_id, name, CASE WHEN min(rel_path) = max(rel_path) THEN min(rel_path) END AS path
  FROM spellings GROUP BY workspace_id, name
), targets AS (
  SELECT link.rowid AS link_id, link.workspace_id, link.rel_path_fold, link.doc_name,
    link.created_at, link.fix_to, link.removing,
    page.doc_id IS NOT NULL AS by_id,
    CASE
      WHEN page.doc_id IS NOT NULL THEN page.rel_path
      WHEN link.page_id IS NULL THEN by_name.path
    END AS path
  FROM asset_link AS link
  LEFT JOIN doc_mapping AS page
    ON page.workspace_id = link.workspace_id AND page.doc_id = link.page_id
  LEFT JOIN by_name
    ON by_name.workspace_id = link.workspace_id AND by_name.name = substr(link.doc_name, length('//unresolved/') + 1)
), ranked AS (
  SELECT link_id, path, row_number() OVER (
    PARTITION BY workspace_id, rel_path_fold, path
    ORDER BY by_id DESC, removing DESC, fix_to IS NOT NULL DESC,
      doc_name = '//unresolved/' || path DESC, created_at DESC, link_id DESC
  ) AS priority
  FROM targets WHERE path IS NOT NULL
)
UPDATE asset_link AS link SET doc_name = ranked.path
FROM ranked WHERE ranked.link_id = link.rowid AND ranked.priority = 1;--> statement-breakpoint
UPDATE `notice` SET `detail` = json_set(`detail`, '$.docName', json_extract(`detail`, '$.file')) WHERE `actor` = 'local-file-sync' AND `reason` IN ('document-version-kept', 'document-not-utf8') AND json_valid(`detail`) AND json_type(`detail`, '$.file') = 'text';--> statement-breakpoint
DROP TRIGGER `lg_doc_sort_path_insert`;--> statement-breakpoint
DROP TRIGGER `lg_doc_sort_path_rename`;--> statement-breakpoint
DROP INDEX `lg_doc_sort_path`;--> statement-breakpoint
ALTER TABLE `lg_doc` DROP COLUMN `sort_path`;