import {
  assertBrainMutationAuthority,
  type SkillCopyPlacement,
  type SkillCopyPlacementStore,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb } from './db/open.ts';

export function createSkillCopyPlacementStore(
  db: BrainDb,
  brainId: string,
): Required<SkillCopyPlacementStore> {
  return {
    async list() {
      const { rows } = await db.query<{
        skill_name: string;
        copy_path: string;
        synced_hash: string;
      }>(
        'SELECT skill_name, copy_path, synced_hash FROM skill_copy_placements WHERE brain_id = ? ORDER BY skill_name, copy_path',
        [brainId],
      );
      return rows.map(
        (row): SkillCopyPlacement => ({
          skillName: row.skill_name,
          copyPath: row.copy_path,
          syncedHash: row.synced_hash,
        }),
      );
    },
    async record(placements, authority) {
      if (placements.length === 0) return;
      await db.transaction((tx) => {
        assertBrainMutationAuthority(authority);
        for (const { skillName, copyPath, syncedHash } of placements)
          tx.query(
            'INSERT INTO skill_copy_placements(brain_id, skill_name, copy_path, synced_hash) VALUES(?, ?, ?, ?) ON CONFLICT(brain_id, skill_name, copy_path) DO UPDATE SET synced_hash = excluded.synced_hash, updated_at = excluded.updated_at',
            [brainId, skillName, copyPath, syncedHash],
          );
      });
    },
    async forget(skillName, copyPaths, authority) {
      await db.transaction((tx) => {
        assertBrainMutationAuthority(authority);
        if (copyPaths === undefined)
          tx.query('DELETE FROM skill_copy_placements WHERE brain_id = ? AND skill_name = ?', [
            brainId,
            skillName,
          ]);
        else
          for (const copyPath of copyPaths)
            tx.query(
              'DELETE FROM skill_copy_placements WHERE brain_id = ? AND skill_name = ? AND copy_path = ?',
              [brainId, skillName, copyPath],
            );
      });
    },
    async converted() {
      const { rows } = await db.query<{ done: number }>(
        'SELECT 1 AS done FROM skill_copy_conversions WHERE brain_id = ?',
        [brainId],
      );
      return rows.length > 0;
    },
    async finishConversion(authority) {
      await db.transaction((tx) => {
        assertBrainMutationAuthority(authority);
        tx.query('DELETE FROM skill_copy_placements WHERE brain_id = ?', [brainId]);
        tx.query(
          'INSERT INTO skill_copy_conversions(brain_id) VALUES(?) ON CONFLICT(brain_id) DO NOTHING',
          [brainId],
        );
      });
    },
  };
}
