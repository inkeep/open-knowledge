import { forgetParsedSkillDirs, scanGlobalInPlaceSkills } from './in-place-skills.ts';
import { getLogger } from './logger.ts';
import {
  createMachineSkillSyncedTexts,
  type MachineSkillSyncedTexts,
} from './machine-skill-synced-texts.ts';
import { resyncRecordedSkillCopies } from './skill-placements.ts';
import { createSkillsCatalogCache, type SkillsCatalogCache } from './skills-catalog-cache.ts';

export interface MachineSkillCatalog {
  readonly home: string;
  readonly catalog: SkillsCatalogCache;
  readonly synced: MachineSkillSyncedTexts;
  changing<T>(write: () => T | Promise<T>): Promise<T>;
}

const log = getLogger('machine-skills');

export function createMachineSkillCatalog(home: string): MachineSkillCatalog {
  const catalog = createSkillsCatalogCache({
    homeDirOverride: home,
    log,
  });
  const syncCopies = () =>
    resyncRecordedSkillCopies(home, home, scanGlobalInPlaceSkills(home), 'global');
  return {
    home,
    catalog,
    synced: createMachineSkillSyncedTexts(),
    changing: async (write) => {
      await syncCopies();
      const result = await write();
      forgetParsedSkillDirs();
      catalog.bumpSkillsCatalogGen();
      await syncCopies();
      return result;
    },
  };
}
