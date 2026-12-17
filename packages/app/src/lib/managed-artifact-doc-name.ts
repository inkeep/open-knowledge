import {
  parseBrainSkillBundleDoc,
  skillFileLivePath,
  skillLivePath,
} from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';

export { skillLivePath };

export function skillEntryLivePath(
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath' | 'hostQualifier'>,
): string {
  return skill.scope === 'project'
    ? skillEntryDocPath(skill)
    : skillLivePath(skill.scope, skill.name, skill.hostQualifier);
}

function skillEntryDocPath(skill: Pick<SkillsListEntry, 'path' | 'canonicalPath'>): string {
  return skill.canonicalPath ?? skill.path;
}

export function skillEntryFileLivePath(
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath' | 'hostQualifier'>,
  rel: string,
): string {
  if (skill.scope !== 'project')
    return skillFileLivePath(skill.scope, skill.name, rel, skill.hostQualifier);
  return brainSkillFilePath(skillEntryDocPath(skill), rel);
}

export function brainSkillFilePath(skillMdPath: string, rel: string): string {
  return `${skillMdPath.slice(0, skillMdPath.lastIndexOf('/') + 1)}${rel}`;
}

export function parseBrainSkillContentPath(documentPath: string): string | null {
  const parsed = parseBrainSkillBundleDoc(documentPath);
  return parsed?.kind === 'skill' ? parsed.name : null;
}
