import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName } from '@/components/entity-name';
import { useDocumentContext } from '@/editor/DocumentContext';
import { tabIdsForSkill } from '@/hooks/use-reconcile-skill-tabs';
import { useDeleteUndo } from '@/lib/content-trash';
import type { ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { isBrainBehaviorSkill, skillCopyHost, skillFolderRoots } from '@/lib/skill-scope';
import { deleteSkill } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

interface Props {
  skill: SkillsListEntry | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}

function otherFolders(skill: SkillsListEntry): string[] {
  const own = skill.path.split('/').slice(0, -2).join('/');
  const ownRoot = skill.scope === 'global' ? `~/${own}` : own;
  return skillFolderRoots(skill).filter((root) => root !== ownRoot);
}

export function SkillDeleteDialog({ skill, onOpenChange, onDeleted }: Props) {
  const { t } = useLingui();
  const brainTrash = useDeleteUndo();
  const { closeTabs, openTabs } = useDocumentContext();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<ProseMessage | null>(null);
  const storeBuiltin = skill !== null && isBrainBehaviorSkill(skill);

  async function handleDelete(target: SkillsListEntry) {
    setDeleting(true);
    setFailure(null);
    const host = skillCopyHost(target);
    const result = await deleteSkill(target.scope, target.name, { host, path: target.path });
    setDeleting(false);
    const skillName = <EntityName>{target.name}</EntityName>;
    if (!result.ok) {
      const message = msg({ message: "Couldn't delete {name}. {detail}" });
      setFailure({
        text: {
          ...message,
          values: { name: escapeNameForDisplay(target.name), detail: result.error },
        },
        rich: renderLocalizedMessage(message, { name: skillName, detail: <>{result.error}</> }),
      });
      return;
    }
    const title = <Trans>Skill {skillName} deleted</Trans>;
    if (result.warnings.length > 0) {
      toast.show({
        title: title,
        tone: 'warning',
        description: result.warnings.join(' '),
        lifetime: { kind: 'timed', ms: 30_000 },
      });
    } else {
      toast.show({ title: title, tone: 'success' });
    }
    closeTabs(tabIdsForSkill(openTabs, target.scope, target.name, host), { force: true });
    onDeleted();
    onOpenChange(false);
  }

  if (skill === null) return null;
  const skillName = <EntityName>{skill.name}</EntityName>;
  const path = (
    <code className="font-mono" translate="no">
      {escapeNameForDisplay(skill.path)}
    </code>
  );
  const toTrash = brainTrash && skill.scope === 'project';
  const folders = otherFolders(skill).join(', ');
  return (
    <ConfirmationDialog
      open
      onOpenChange={(open) => {
        if (open) return;
        setFailure(null);
        onOpenChange(false);
      }}
      pending={deleting}
      onConfirm={() => handleDelete(skill)}
      destructive
      {...(storeBuiltin
        ? {
            title: <Trans>Remove {skillName} from this brain?</Trans>,
            action: t`Remove`,
            pendingAction: t`Removing`,
          }
        : {
            title: <Trans>Delete skill {skillName}</Trans>,
            action: t`Delete`,
            pendingAction: t`Deleting`,
          })}
      failure={failure}
      description={
        <>
          {storeBuiltin ? (
            <Trans>
              This deletes every copy from the brain. Agents working in it stop following
              OpenKnowledge's rules.
            </Trans>
          ) : skill.origin?.source &&
            /\/plugins\/(?:cache|marketplaces)\//.test(skill.origin.source) ? (
            <Trans>
              This permanently removes {path}. The plugin it was copied from is untouched — its
              read-only version will show up as detected again.
            </Trans>
          ) : toTrash ? (
            <Trans>
              This moves {path} to the brain's trash. Agents that invoke this skill by name will
              fail until it's restored or recreated.
            </Trans>
          ) : (
            <Trans>
              This permanently removes {path}. Agents that invoke this skill by name will fail until
              it's recreated.
            </Trans>
          )}
          {folders === '' ? null : (
            <>
              {' '}
              <span>{t`Agents that read ${folders} lose it too.`}</span>
            </>
          )}
        </>
      }
    />
  );
}
