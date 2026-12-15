import { getLogger } from './logger.ts';
import {
  createSkillProvenance,
  type SkillProvenance,
  type SkillProvenanceOptions,
} from './skill-provenance.ts';
import { createSkillsCatalogCache } from './skills-catalog-cache.ts';

export type {
  SkillImportRecord,
  SkillListProvenance,
  SkillProvenance,
  SkillProvenanceListPass,
  SkillProvenanceListRow,
} from './skill-provenance.ts';
export { carryOverSkillsLock, createSkillProvenance } from './skill-provenance.ts';
export {
  type StudioSkillProvenanceHost,
  studioSkillProvenanceHost,
} from './skills-served/studio-provenance.ts';

export function createFolderSkillProvenance(options: {
  readonly projectDir: string;
  readonly contentDir: string;
  readonly home: string;
  readonly projectRecords?: SkillProvenanceOptions['projectRecords'];
  readonly revertableSkills?: SkillProvenanceOptions['revertableSkills'];
}): SkillProvenance {
  const log = getLogger('skill-provenance');
  return createSkillProvenance({
    projectDir: options.projectDir,
    contentDir: options.contentDir,
    skillsHome: options.home,
    pluginSkillsByName: createSkillsCatalogCache({ homeDirOverride: options.home, log })
      .pluginSkillsByName,
    log,
    ...(options.projectRecords === undefined ? {} : { projectRecords: options.projectRecords }),
    ...(options.revertableSkills === undefined
      ? {}
      : { revertableSkills: options.revertableSkills }),
  });
}
