import {
  isOpenKnowledgeSkillRepo,
  OPENKNOWLEDGE_BUILTIN_SKILL_NAMES,
} from '@inkeep/openknowledge-core/constants/skills';
import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { useSkills } from '@/hooks/use-skills';
import { useAddableSkillScopes } from '@/lib/device-skills';
import { openSkillPreviewTab } from '@/lib/open-managed-artifact-tab';

type SkillRef = Pick<SkillSearchResult, 'source' | 'name'>;

function sameSkillHome(a: string | undefined, result: SkillRef): boolean {
  return (
    a === result.source ||
    (OPENKNOWLEDGE_BUILTIN_SKILL_NAMES.has(result.name) &&
      a !== undefined &&
      isOpenKnowledgeSkillRepo(a) &&
      isOpenKnowledgeSkillRepo(result.source))
  );
}

export function findImportedSkill(
  entries: readonly SkillsListEntry[],
  result: SkillRef,
): SkillsListEntry | null {
  return (
    entries.find(
      (s) =>
        sameSkillHome(s.origin?.source, result) &&
        (s.name === result.name ||
          s.name === `${result.name}-imported` ||
          s.name.startsWith(`${result.name}-imported-`)),
    ) ?? null
  );
}

export function addedEntries(
  entries: readonly SkillsListEntry[],
  result: SkillRef,
  scopes: readonly SkillScope[],
): readonly SkillsListEntry[] {
  return scopes.flatMap((scope) => {
    const entry = findImportedSkill(
      entries.filter((s) => s.scope === scope),
      result,
    );
    return entry ? [entry] : [];
  });
}

export function useSkillDirectory({
  scope,
  onNavigate,
}: {
  scope?: SkillScope;
  onNavigate?: () => void;
} = {}) {
  const openSkill = useOpenSkill();
  const skills = useSkills();
  const offeredScopes = useAddableSkillScopes();
  const listed = skills.status === 'ready' ? skills.data : [];

  const addedScopes = (r: SkillSearchResult): readonly SkillScope[] =>
    addedEntries(listed, r, offeredScopes).map((entry) => entry.scope);

  function openResult(r: SkillSearchResult): void {
    onNavigate?.();
    const added = addedEntries(listed, r, offeredScopes);
    if (added.length === offeredScopes.length) {
      const existing = added.find((entry) => entry.scope === scope) ?? added[0];
      if (existing) {
        openSkill(existing.scope, existing.name);
        return;
      }
    }
    openSkillPreviewTab({
      flavor: 'explore',
      source: r.source,
      name: r.name,
      subtitle: r.source,
      level: scope,
    });
  }

  return { addedScopes, openResult };
}
