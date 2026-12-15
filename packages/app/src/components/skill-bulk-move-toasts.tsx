import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { EntityName } from '@/components/entity-name';
import { type MoveSkillScopeResult, skillMoveRetainedBatchToast } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

export interface BulkSkillMoveResult {
  readonly key: string;
  readonly name: string;
  readonly result: MoveSkillScopeResult;
}

export function showBulkSkillMoveToasts(input: {
  results: readonly BulkSkillMoveResult[];
  toScope: SkillScope;
}): void {
  const { results, toScope } = input;
  const failures = results.flatMap(({ name, result }) =>
    result.ok ? [] : [{ name, outcome: result.outcome }],
  );
  const warned = results.flatMap(({ key, name, result }) =>
    result.ok && result.warnings !== undefined
      ? [{ key, name, text: result.warnings.join(' ') }]
      : [],
  );
  const moved = results.length - failures.length;
  const retainedSummary = skillMoveRetainedBatchToast({
    failures,
    moved,
    total: results.length,
    toScope,
  });
  if (retainedSummary !== undefined) {
    toast.show(retainedSummary);
  }
  if (warned.length > 0) {
    toast.show({
      title: t`Some skills were moved with a warning`,
      tone: 'warning',
      description: (
        <ul className="flex list-none flex-col gap-1">
          {warned.map((entry) => (
            <li key={entry.key}>
              <EntityName>{entry.name}</EntityName>: {entry.text}
            </li>
          ))}
        </ul>
      ),
      lifetime: { kind: 'timed', ms: 30_000 },
    });
  } else if (retainedSummary === undefined && moved > 0) {
    toast.show({
      title:
        toScope === 'global'
          ? t`Moved ${moved} skills to Global`
          : t`Moved ${moved} skills to Brain`,
      tone: 'success',
    });
  }
}
