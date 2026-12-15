import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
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
      id: `${OPENKNOWLEDGE_PLUGINS_REPO}/${skill.name}`,
      name: skill.name,
      source: OPENKNOWLEDGE_PLUGINS_REPO,
      description: skill.description ?? '',
      installs: skill.installs,
      publisher: OPENKNOWLEDGE_PLUGINS_REPO.split('/')[0] ?? null,
    }))
    .sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1));

  return {
    skills,
    isPending: listed.isPending,
    failed: listed.isError,
  };
}
