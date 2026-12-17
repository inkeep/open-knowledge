import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { Fragment, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName } from '@/components/entity-name';
import { useDocumentContext } from '@/editor/DocumentContext';
import { tabIdsForSkill } from '@/hooks/use-reconcile-skill-tabs';
import { toastCutShort, useDeleteUndo } from '@/lib/content-trash';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { brainNameOf } from '@/lib/shown-brain-listing';
import { skillCopyHost } from '@/lib/skill-scope';
import { deleteSkill } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

interface Props {
  skills: readonly SkillsListEntry[] | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}

export function SkillBulkDeleteDialog({ skills, onOpenChange, onDeleted }: Props) {
  const { t } = useLingui();
  const toTrash = useDeleteUndo();
  const { closeTabs, openTabs } = useDocumentContext();
  const [deleting, setDeleting] = useState(false);
  const [progress, setProgress] = useState(0);

  async function handleDelete(targets: readonly SkillsListEntry[]) {
    setDeleting(true);
    setProgress(0);
    let deleted = 0;
    let unconfirmed = false;
    const warned: { key: string; name: string; text: string }[] = [];
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    for (const target of targets) {
      if (signal.aborted) break;
      setProgress((n) => n + 1);
      const host = skillCopyHost(target);
      const result = await deleteSkill(
        target.scope,
        target.name,
        { host, path: target.path },
        requestScope,
      );
      if (!result.ok) {
        if (signal.aborted) {
          unconfirmed = result.cut === 'in-flight';
          break;
        }
        const { error } = result;
        const skillName = <EntityName>{target.name}</EntityName>;
        const detail = <>{error}</>;
        toast.show({
          title: (
            <Trans>
              Couldn't delete {skillName}: {detail}
            </Trans>
          ),
          tone: 'error',
        });
        continue;
      }
      deleted += 1;
      if (signal.aborted) break;
      if (result.warnings.length > 0) {
        warned.push({
          key: `${target.scope}/${target.path}`,
          name: target.name,
          text: result.warnings.join(' '),
        });
      }
      closeTabs(tabIdsForSkill(openTabs, target.scope, target.name, host), { force: true });
    }
    if (signal.aborted) {
      const brain = brainNameOf(requestScope.brain);
      if (brain !== null)
        toastCutShort('deleted-skills', deleted, targets.length, brain, unconfirmed);
      return;
    }
    setDeleting(false);
    if (warned.length > 0) {
      toast.show({
        title: t`Some skills were deleted with a warning`,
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
    } else if (deleted > 0) {
      toast.show({ title: t`Deleted ${deleted} skills`, tone: 'success' });
    }
    onDeleted();
    onOpenChange(false);
  }

  if (skills === null) return null;
  const names = (
    <>
      {skills.map(({ scope, path, name }, index) => (
        <Fragment key={`${scope}/${path}`}>
          <span>{index === 0 ? '' : ', '}</span>
          <EntityName>{name}</EntityName>
        </Fragment>
      ))}
    </>
  );
  const count = skills.length;
  const itemName = escapeNameForDisplay(t`${count} skills`);
  return (
    <ConfirmationDialog
      open
      onOpenChange={(open) => {
        if (!open) onOpenChange(false);
      }}
      pending={deleting}
      onConfirm={() => handleDelete(skills)}
      destructive
      title={t`Delete ${itemName}`}
      action={t`Delete`}
      pendingAction={t`Deleting ${progress} of ${count}`}
      description={
        toTrash ? (
          <Trans>
            This moves {names} to the brain's trash. Agents that invoke these skills by name will
            fail until they're restored or recreated.
          </Trans>
        ) : (
          <Trans>
            This permanently removes {names}. Agents that invoke these skills by name will fail
            until they're recreated.
          </Trans>
        )
      }
    />
  );
}
