import { resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME } from '@inkeep/openknowledge-core';
import { scanGlobalInPlaceSkillsAsync } from './in-place-skills.ts';
import type { PinoLogger } from './logger.ts';
import {
  genuineInPlaceNames,
  migrateStoreSkillsInPlace,
  USER_HOST_ROOTS_BY_PRECEDENCE,
} from './skill-migrate.ts';

export interface LegacySkillMigrationOptions {
  readonly home: string;
  readonly log: Pick<PinoLogger, 'info' | 'warn'>;
}

export async function migrateLegacySkillFolders(
  options: LegacySkillMigrationOptions,
): Promise<void> {
  const { home, log } = options;
  try {
    const gm = await migrateStoreSkillsInPlace({
      projectDir: home,
      skillsRoot: resolve(home, OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME),
      hostRoots: USER_HOST_ROOTS_BY_PRECEDENCE,
      inPlaceNames: async () => genuineInPlaceNames(home, await scanGlobalInPlaceSkillsAsync(home)),
    });
    if (gm.migrated.length + gm.skipped.length > 0) {
      log.info?.(
        {
          event: 'global-store-skills-migrated-in-place',
          migrated: gm.migrated,
          skipped: gm.skipped,
        },
        `Migrated ${gm.migrated.length} global store skill(s) in place (${gm.skipped.length} skipped).`,
      );
    }
  } catch (err) {
    log.warn?.(
      { err, event: 'global-store-skill-migration-failed' },
      'Global store-skill in-place migration failed (non-fatal).',
    );
  }
}
