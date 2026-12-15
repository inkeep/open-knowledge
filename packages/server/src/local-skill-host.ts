import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  catalogRawScopeToOkScope,
  isDetectedSkillInProject,
  isSkillOutsideOpenProject,
} from '@inkeep/openknowledge-core';
import { resolveBrainIdentity } from '@inkeep/openknowledge-core/shadow-repo-layout';
import { enumerateInstalledSkills } from '@inkeep/openknowledge-core/skills-catalog';
import { isActivatedSkillRoot } from './in-place-skills.ts';
import { getLogger } from './runtime-logger.ts';
import { detectBrainSkillEditors } from './skill-install.ts';
import { resolveSkillTargets } from './skill-projection.ts';
import type { LocalSkillHost } from './skills-served/studio-store.ts';

const _log = getLogger('skills');

export function createLocalSkillHost(options: {
  readonly projectDir: string;
  readonly contentDir: string;
  readonly home: string;
}): LocalSkillHost {
  const { projectDir: brainDir, contentDir, home } = options;
  return {
    installableEditors: () => detectBrainSkillEditors(brainDir),
    hubOffered: () => isActivatedSkillRoot(brainDir, 'project', AGENTS_SKILLS_ROOT, home),
    configuredTargets: () => resolveSkillTargets(brainDir),
    diskSkillMd: (folder) => {
      const path = join(contentDir, folder, 'SKILL.md');
      return existsSync(path) ? readFileSync(path, 'utf-8') : undefined;
    },
    installedSkills: (served) => {
      const identity = resolveBrainIdentity(brainDir);
      const physicalBrainDir = resolve(brainDir);
      const found = enumerateInstalledSkills({ projectDir: identity, home });
      const skills = found.skills
        .filter(
          (skill) =>
            catalogRawScopeToOkScope(skill.provenance.scope) === 'project' &&
            isDetectedSkillInProject(skill.provenance, identity) &&
            !served.has(skill.name),
        )
        .map((skill) =>
          isSkillOutsideOpenProject(skill.provenance, skill.home, physicalBrainDir)
            ? { ...skill, outsideProject: true }
            : skill,
        );
      const names = new Set(skills.map((skill) => skill.name));
      return {
        skills,
        packs: found.packs.filter((pack) => pack.skills.some((name) => names.has(name))),
      };
    },
  };
}
