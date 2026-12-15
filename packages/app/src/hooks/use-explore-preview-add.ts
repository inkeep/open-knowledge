import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { useState } from 'react';
import { findImportedSkill } from '@/hooks/use-skill-directory';
import { useSkills } from '@/hooks/use-skills';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { importSkill } from '@/lib/skills-api';

export type ExploreAddState =
  | { readonly kind: 'not-added' }
  | { readonly kind: 'adding' }
  | {
      readonly kind: 'added';
      readonly name: string;
      readonly path?: string;
      readonly warnings: readonly string[];
    }
  | { readonly kind: 'name-taken' }
  | { readonly kind: 'failed'; readonly cause: string };

export interface ExplorePreviewAdd {
  readonly stateOf: (scope: SkillScope) => ExploreAddState;
  readonly add: (scope: SkillScope) => Promise<void>;
}

const NAME_TAKEN_STATUS = 409;

export function useExplorePreviewAdd({
  source,
  name,
}: {
  source: string;
  name: string;
}): ExplorePreviewAdd {
  const skills = useSkills();
  const [outcomes, setOutcomes] = useState<Partial<Record<SkillScope, ExploreAddState>>>({});

  function stateOf(scope: SkillScope): ExploreAddState {
    const outcome = outcomes[scope];
    if (outcome) return outcome;
    const listed =
      skills.status === 'ready'
        ? findImportedSkill(
            skills.data.filter((s) => s.scope === scope),
            { source, name },
          )
        : null;
    return listed ? { kind: 'added', name: listed.name, warnings: [] } : { kind: 'not-added' };
  }

  async function add(scope: SkillScope): Promise<void> {
    const settle = (next: ExploreAddState | undefined) =>
      setOutcomes((prev) => ({ ...prev, [scope]: next }));
    settle({ kind: 'adding' });
    const requestScope = takeBrainRequestScope();
    const res = await importSkill({ source, skill: name, scope }, requestScope);
    if (requestScope.signal.aborted) {
      settle(undefined);
      return;
    }
    if (res.ok) {
      settle({
        kind: 'added',
        name: res.name,
        ...(res.path === undefined ? {} : { path: res.path }),
        warnings: res.warnings,
      });
      return;
    }
    settle(
      res.status === NAME_TAKEN_STATUS
        ? { kind: 'name-taken' }
        : { kind: 'failed', cause: res.error },
    );
  }

  return { stateOf, add };
}
