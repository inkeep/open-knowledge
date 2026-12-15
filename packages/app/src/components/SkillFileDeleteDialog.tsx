// oxlint-disable ok/no-raw-error-toast -- pre-rule backlog: toasts here show raw error text; delete this line once the file maps each failure to written copy. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-error-toast

import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName } from '@/components/entity-name';
import { useDocumentContext } from '@/editor/DocumentContext';
import { tabIdsForSkillFile } from '@/hooks/use-reconcile-skill-tabs';
import { useDeleteUndo } from '@/lib/content-trash';
import { unconfirmedSkillChangeGuidance } from '@/lib/public-api-guidance';
import { skillCopyHost, skillDir } from '@/lib/skill-scope';
import { deleteSkillFile } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { showUnconfirmedChange } from '@/lib/unconfirmed-change-toast';

export interface SkillFileDeleteTarget {
  skill: SkillsListEntry;
  filePath: string;
}

export function SkillFileDeleteDialog({
  target,
  onOpenChange,
}: {
  target: SkillFileDeleteTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const toTrash = useDeleteUndo();
  const { closeTabs, openTabs } = useDocumentContext();
  const [deleting, setDeleting] = useState(false);

  async function handleDelete({ skill, filePath }: SkillFileDeleteTarget) {
    setDeleting(true);
    const host = skillCopyHost(skill);
    const result = await deleteSkillFile({
      scope: skill.scope,
      name: skill.name,
      ...(host !== undefined ? { host } : {}),
      path: filePath,
    });
    setDeleting(false);
    if (!result.ok) {
      if (result.unconfirmed) {
        onOpenChange(false);
        showUnconfirmedChange(unconfirmedSkillChangeGuidance());
        return;
      }
      toast.show({ title: t`Couldn't delete file: ${result.error}`, tone: 'error' });
      return;
    }
    const path = (
      <code className="font-mono" translate="no">
        {escapeNameForDisplay(filePath)}
      </code>
    );
    if (!result.existed) {
      toast.show({ title: <Trans>{path} is no longer in this skill</Trans>, tone: 'error' });
      onOpenChange(false);
      return;
    }
    toast.show({ title: <Trans>Deleted {path}</Trans>, tone: 'success' });
    closeTabs(tabIdsForSkillFile(openTabs, skill, filePath, host), { force: true });
    onOpenChange(false);
  }

  if (target === null) return null;
  const itemName = (
    <code className="font-mono" translate="no">
      {escapeNameForDisplay(target.filePath)}
    </code>
  );
  const path = (
    <code className="font-mono" translate="no">
      {escapeNameForDisplay(`${skillDir(target.skill.path)}/${target.filePath}`)}
    </code>
  );
  const skillName = <EntityName>{target.skill.name}</EntityName>;
  const skillFile = (
    <code className="font-mono" translate="no">
      SKILL.md
    </code>
  );
  return (
    <ConfirmationDialog
      open
      onOpenChange={(open) => {
        if (!open) onOpenChange(false);
      }}
      pending={deleting}
      onConfirm={() => handleDelete(target)}
      destructive
      title={<Trans>Delete {itemName}</Trans>}
      action={t`Delete`}
      pendingAction={t`Deleting`}
      description={
        toTrash ? (
          <Trans>
            This moves {path} from the {skillName} skill to the brain's trash. Anything in{' '}
            {skillFile} that points at it will break until it's restored or recreated.
          </Trans>
        ) : (
          <Trans>
            This permanently removes {path} from the {skillName} skill. Anything in {skillFile} that
            points at it will break until it's recreated.
          </Trans>
        )
      }
    />
  );
}
