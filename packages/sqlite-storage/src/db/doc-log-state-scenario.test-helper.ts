import type { BrainQueryable } from './contract.ts';

export async function seedLogDocuments(db: BrainQueryable): Promise<void> {
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('project-1', 'project-1')");
  await db.query(
    `INSERT INTO docs (doc_id, brain_id, name, current_epoch, deleted_at) VALUES
       ('doc-a', 'project-1', 'rewritten.md', 'epoch-a2', NULL),
       ('doc-b', 'project-1', 'long.md', 'epoch-b1', NULL),
       ('doc-d', 'project-1', 'gone.md', 'epoch-d1', 60)`,
  );
}
