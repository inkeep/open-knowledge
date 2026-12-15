import { createSkillImportRecordStore } from '../skill-imports.ts';
import type { BrainDb } from './contract.ts';

const RECORD = {
  source: 'acme/studio',
  skill: 'pdf',
  contentHash: 'upstream-a',
  files: ['guide.md'],
  localHash: 'local-a',
  baselineRef: 'baseline-a',
  importedAt: '2026-11-11T00:00:00.000Z',
  importedBy: 'person-a',
};

export interface SkillImportsAfterMigration {
  readonly recorded: unknown;
  readonly renamed: unknown;
  readonly rows: readonly unknown[];
  readonly unknownBrainRefusal: string | null;
}

export async function exerciseSkillImportsAfterMigration(
  db: BrainDb,
): Promise<SkillImportsAfterMigration> {
  const store = createSkillImportRecordStore(db, 'p');
  await store.change(() => ({ pdf: RECORD }));
  await store.change((records) => ({ ...records, sign: { ...RECORD, contentHash: 'upstream-b' } }));
  const recorded = await store.read();
  await store.change(({ pdf, ...rest }) => (pdf === undefined ? rest : { ...rest, forms: pdf }));
  let unknownBrainRefusal: string | null = null;
  try {
    await db.query(
      "INSERT INTO skill_imports (brain_id, skill_name, entry_json) VALUES ('missing', 'pdf', '{}')",
    );
  } catch (error) {
    unknownBrainRefusal = error instanceof Error ? error.message : String(error);
  }
  return {
    recorded,
    renamed: await store.read(),
    rows: (await db.query('SELECT brain_id, skill_name FROM skill_imports ORDER BY skill_name'))
      .rows,
    unknownBrainRefusal,
  };
}
