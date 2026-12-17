// oxlint-disable ok/no-raw-error-toast -- pre-rule backlog: toasts here show raw error text; delete this line once the file maps each failure to written copy. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-error-toast

import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useState } from 'react';
import {
  useManagedArtifactRetarget,
  useSkillFileTabRetarget,
} from '@/components/ManagedArtifactProperties';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import { Input } from '@/components/ui/input';
import { isValidBundleFilePath } from '@/lib/skill-bundle-paths';
import { skillCopyHost } from '@/lib/skill-scope';
import { renameSkillFile } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { useFileWriteKey } from '@/lib/use-file-write-key';

export interface SkillFileRenameTarget {
  skill: SkillsListEntry;
  filePath: string;
}

export function SkillFileRenameDialog({
  target,
  onOpenChange,
}: {
  target: SkillFileRenameTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const retarget = useManagedArtifactRetarget();
  const retargetSkillFiles = useSkillFileTabRetarget();
  const inputId = useId();
  const [path, setPath] = useState('');
  const write = useFileWriteKey();
  const [saving, setSaving] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-seed only when the target changes, not on every keystroke.
  useEffect(() => {
    if (target) setPath(target.filePath);
  }, [target?.skill.scope, target?.skill.name, target?.filePath]);

  if (!target) return null;

  const trimmed = path.trim();
  const unchanged = trimmed === target.filePath;
  const invalid = trimmed === '' || !isValidBundleFilePath(trimmed);
  const canSave = !invalid && !unchanged && !saving;

  async function submit() {
    if (!target || !canSave) return;
    const fileAttempt = target.skill.scope === 'project' ? write.begin(target, trimmed) : undefined;
    if (fileAttempt === null) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    const host = target.skill.scope === 'project' ? skillCopyHost(target.skill) : undefined;
    const result = await renameSkillFile({
      scope: target.skill.scope,
      ...(fileAttempt === undefined ? {} : { fileAttempt }),
      name: target.skill.name,
      ...(host === undefined ? {} : { host }),
      from: target.filePath,
      to: trimmed,
    });
    setSaving(false);
    if (fileAttempt !== undefined) write.settleSkillWrite(fileAttempt, result);
    if (!result.ok) {
      toast.show({ title: t`Rename failed: ${result.error}`, tone: 'error' });
      return;
    }
    if (result.fromDocumentPath !== undefined && result.toDocumentPath !== undefined) {
      retarget(result.fromDocumentPath, result.toDocumentPath);
    }
    retargetSkillFiles(
      {
        scope: target.skill.scope,
        name: target.skill.name,
        path: target.filePath,
        ...(host === undefined ? {} : { host }),
      },
      { name: target.skill.name, path: result.to },
    );
    const path = (
      <code className="font-mono" translate="no">
        {escapeNameForDisplay(result.to)}
      </code>
    );
    toast.show({ title: <Trans>Renamed to {path}</Trans>, tone: 'success' });
    onOpenChange(false);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onOpenChange(false);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <Trans>Rename file</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Move or rename this file inside the skill — the path stays under references/ or
              scripts/.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={inputId}>
            <Trans>Path</Trans>
          </Label>
          <Input
            id={inputId}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            aria-invalid={invalid && trimmed !== ''}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
          />
          {invalid && trimmed !== '' ? (
            <p className="text-destructive text-xs">
              <Trans>
                Use a relative path inside the skill (no .., no spaces; SKILL.md is managed).
              </Trans>
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={() => void submit()} disabled={!canSave}>
            {saving ? <Trans>Renaming</Trans> : <Trans>Rename</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
