INSERT INTO `search_jobs` (`doc_id`, `epoch`, `through_seq`, `generation`, `available_at`, `deadline`, `attempts`)
SELECT d.`doc_id`, d.`current_epoch`, s.`head_seq`, lower(hex(randomblob(16))), 0, 0, 0
  FROM `docs` d
  JOIN `doc_log_state` s ON s.`doc_id` = d.`doc_id` AND s.`epoch` = d.`current_epoch`
 WHERE d.`deleted_at` IS NULL
   AND s.`head_seq` > 0
   AND d.`name` GLOB 'SKILL.*'
   AND lower(substr(d.`name`, 7)) IN ('md', 'mdx')
   AND NOT EXISTS (SELECT 1 FROM `doc_md_heads` m WHERE m.`doc_id` = d.`doc_id`)
ON CONFLICT (`doc_id`) DO NOTHING;
