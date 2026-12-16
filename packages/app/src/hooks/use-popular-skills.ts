import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { ownerOf } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { useResourceQuery } from '@/lib/data/resource';
import { popularSkills } from '@/lib/data/resources/popular-skills';

const POPULAR_SKILLS_LIMIT = 24;

export function usePopularSkills(): {
  readonly skills: readonly SkillSearchResult[];
  readonly isPending: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
} {
  const { data, isPending, isError, refetch } = useResourceQuery(
    popularSkills,
    {},
    POPULAR_SKILLS_LIMIT,
  );

  return {
    skills: (data?.items ?? []).map((row) => ({
      id: `${row.source}/${row.name}`,
      name: row.name,
      source: row.source,
      description: row.description ?? '',
      installs: row.installs,
      publisher: ownerOf(row.source),
    })),
    isPending,
    failed: isError,
    retry: () => void refetch(),
  };
}
