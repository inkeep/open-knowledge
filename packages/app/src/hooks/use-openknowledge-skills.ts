import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { ownerOf } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { useResourceQuery } from '@/lib/data/resource';
import { discoveredSkills } from '@/lib/data/resources/discovered-skills';

export function useOpenKnowledgeSkills(enabled = true): {
  readonly skills: readonly SkillSearchResult[];
  readonly isPending: boolean;
  readonly failed: boolean;
} {
  const listed = useResourceQuery(discoveredSkills, { enabled });
  const skills = (listed.data?.items ?? [])
    .map((skill) => ({
      id: `${skill.source}/${skill.name}`,
      name: skill.name,
      source: skill.source,
      description: skill.description ?? '',
      installs: skill.installs,
      publisher: ownerOf(skill.source),
    }))
    .sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1));

  return {
    skills,
    isPending: listed.isPending,
    failed: listed.isError,
  };
}
