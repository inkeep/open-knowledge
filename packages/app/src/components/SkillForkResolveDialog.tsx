import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useId, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName, renderFilePath } from '@/components/entity-name';
import { Label } from '@/components/ui/base-label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/base-radio-group';
import { useDocumentContext } from '@/editor/DocumentContext';
import { findLocalSkillPreviewTabId } from '@/editor/editor-tabs';
import { useSkills } from '@/hooks/use-skills';
import type { ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { skillDir } from '@/lib/skill-scope';
import { resolveGlobalSkillFork } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

interface Props {
  skill: SkillsListEntry | null;
  onOpenChange: (open: boolean) => void;
}

export function SkillForkResolveDialog({ skill, onOpenChange }: Props) {
  const { t } = useLingui();
  const skills = useSkills();
  const { closeTabs, openTabs } = useDocumentContext();
  const groupId = useId();
  const [keep, setKeep] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [failure, setFailure] = useState<ProseMessage | null>(null);

  if (skill === null) return null;
  const { name } = skill;
  const copies = (skills.status === 'ready' ? skills.data : [])
    .filter((entry) => entry.scope === 'global' && entry.name === name)
    .flatMap((entry) => {
      const host = entry.hostQualifier ?? entry.hosts[0];
      return host === undefined ? [] : [{ host, folder: `~/${skillDir(entry.path)}` }];
    });
  const removed = copies.filter((copy) => copy.host !== keep);
  const close = () => {
    setKeep(null);
    setFailure(null);
    onOpenChange(false);
  };

  async function resolve(kept: { host: string; folder: string }) {
    setResolving(true);
    setFailure(null);
    const result = await resolveGlobalSkillFork({ name, keep: kept.host });
    setResolving(false);
    const skillName = <EntityName>{name}</EntityName>;
    if (!result.ok) {
      const message = msg({ message: "Couldn't settle the copies of {name}. {detail}" });
      setFailure({
        text: { ...message, values: { name: escapeNameForDisplay(name), detail: result.error } },
        rich: renderLocalizedMessage(message, { name: skillName, detail: <>{result.error}</> }),
      });
      return;
    }
    const folder = renderFilePath(kept.folder);
    toast.show({
      title: (
        <Trans>
          Kept the copy of {skillName} from {folder}
        </Trans>
      ),
      ...(result.warnings.length > 0
        ? { tone: 'warning', description: result.warnings.join(' ') }
        : { tone: 'success' }),
    });
    closeTabs(
      copies.flatMap(
        (copy) => findLocalSkillPreviewTabId(openTabs, 'detected', name, copy.host, 'global') ?? [],
      ),
      { force: true },
    );
    close();
  }

  const skillName = <EntityName>{name}</EntityName>;
  const kept = copies.find((copy) => copy.host === keep);
  return (
    <ConfirmationDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      pending={resolving}
      available={kept !== undefined}
      onConfirm={() => {
        if (kept !== undefined) void resolve(kept);
      }}
      destructive
      title={<Trans>Keep one copy of {skillName}</Trans>}
      action={t`${plural(copies.length - 1, {
        one: 'Delete the other copy',
        other: 'Delete the other copies',
      })}`}
      pendingAction={t`Deleting`}
      failure={failure}
      description={
        <Trans>
          {skillName} has different copies in more than one AI tool folder. Choose the copy to keep.
          Every other copy is deleted for good: your home folder has no trash, so this can't be
          undone.
        </Trans>
      }
    >
      <div className="flex flex-col gap-2">
        <Label id={groupId}>
          <Trans>Copy to keep</Trans>
        </Label>
        <RadioGroup value={keep} onValueChange={setKeep} aria-labelledby={groupId}>
          {copies.map((copy) => (
            <Label key={copy.host} htmlFor={`${groupId}-${copy.host}`} className="font-normal">
              <RadioGroupItem id={`${groupId}-${copy.host}`} value={copy.host} />
              {renderFilePath(copy.folder)}
            </Label>
          ))}
        </RadioGroup>
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {kept === undefined
            ? null
            : removed.map((copy) => {
                const folder = renderFilePath(copy.folder);
                return (
                  <span key={copy.host} className="block">
                    <Trans>
                      This permanently deletes {folder} and any identical copies in other AI tool
                      folders.
                    </Trans>
                  </span>
                );
              })}
        </p>
      </div>
    </ConfirmationDialog>
  );
}
