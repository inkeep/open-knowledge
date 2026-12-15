import { msg } from '@lingui/core/macro';
import { queryOptions, useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { renderEntityName } from '@/components/entity-name';
import { brainRefusalCopy } from '@/lib/brain-refusal-copy';
import { type BrainReadScope, brainReadKey, useBrainReadScope } from '@/lib/data/brain-read-scope';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { reimportSkill, revertSkill, skillUpdateAvailable } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

function skillUpdateCheck(scope: BrainReadScope, name: string) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'skills', 'upstream', 'get'], {
      brainId: scope.brainId,
      name,
    }),
    queryFn: () => skillUpdateAvailable(name),
    refetchOnWindowFocus: false,
  });
}

function skillWriteKey(scope: BrainReadScope, name: string, write: 'reimport' | 'revert') {
  return [...scope.root, 'skill-write', scope.brainId, name, write];
}

export function useSkillUpdate({ name, imported }: { name: string; imported: boolean }) {
  const skillName = renderEntityName(name);
  const scope = useBrainReadScope();
  const check = skillUpdateCheck(scope, name);
  const availability = useQuery({ ...check, enabled: imported && scope.brainId !== null });
  const available = availability.data === true;
  const checking = availability.isLoading;
  const updateKey = skillWriteKey(scope, name, 'reimport');
  const revertKey = skillWriteKey(scope, name, 'revert');
  const update = useMutation({
    mutationKey: updateKey,
    mutationFn: (_request: { confirmed: boolean }) => reimportSkill({ name }),
    meta: { staleReads: [check.queryKey] },
    onSuccess: ({ source }) =>
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Updated {name} from {source}' }), {
          name: skillName,
          source: renderEntityName(source),
        }),
        tone: 'success',
      }),
    onError: (error, { confirmed }) => {
      if (confirmed) return;
      toast.show({
        title:
          brainRefusalCopy(error) ??
          renderLocalizedMessage(msg({ message: "Couldn't update {name}. Try again." }), {
            name: skillName,
          }),
        tone: 'error',
      });
    },
  });
  const revert = useMutation({
    mutationKey: revertKey,
    mutationFn: () => revertSkill({ name }),
    onSuccess: () =>
      toast.show({
        title: renderLocalizedMessage(
          msg({ message: 'Reverted {name} to the installed version' }),
          { name: skillName },
        ),
        tone: 'success',
      }),
    onError: (error) =>
      toast.show({
        title:
          brainRefusalCopy(error) ??
          renderLocalizedMessage(msg({ message: "Couldn't revert {name}. Try again." }), {
            name: skillName,
          }),
        tone: 'error',
      }),
  });
  const updating = useIsMutating({ mutationKey: updateKey }) > 0;
  const reverting = useIsMutating({ mutationKey: revertKey }) > 0;
  return { available, checking, update, revert, updating, reverting };
}
