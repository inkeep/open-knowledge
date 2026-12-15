import {
  parseBrainSkillBundleDoc,
  skillFileLiveDocName,
  skillLiveDocName,
  stripMdExt,
} from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';

export { skillLiveDocName };

export function skillEntryLiveDocName(
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath' | 'hostQualifier'>,
): string {
  return skill.scope === 'project'
    ? stripMdExt(skillEntryDocPath(skill))
    : skillLiveDocName(skill.scope, skill.name, skill.hostQualifier);
}

function skillEntryDocPath(skill: Pick<SkillsListEntry, 'path' | 'canonicalPath'>): string {
  return skill.canonicalPath ?? skill.path;
}

export function skillEntryFileLiveDocName(
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath' | 'hostQualifier'>,
  rel: string,
): string {
  if (skill.scope !== 'project')
    return skillFileLiveDocName(skill.scope, skill.name, rel, skill.hostQualifier);
  return brainSkillFileDocName(skillEntryDocPath(skill), rel);
}

export function brainSkillFileDocName(skillMdPath: string, rel: string): string {
  const dir = skillMdPath.replace(/(?:^|\/)SKILL(?:\.mdx?)?$/i, '');
  return dir === '' ? stripMdExt(rel) : `${dir}/${stripMdExt(rel)}`;
}

export function parseBrainSkillContentDocName(docName: string): string | null {
  const parsed = parseBrainSkillBundleDoc(docName);
  return parsed?.kind === 'skill' ? parsed.name : null;
}
