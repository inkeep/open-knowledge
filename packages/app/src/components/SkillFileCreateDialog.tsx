import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef, useState } from 'react';
import { skillFileNavigationTarget } from '@/components/navigation-targets';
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
import { useDocumentContext } from '@/editor/DocumentContext';
import { skillEntryFileLiveDocName } from '@/lib/managed-artifact-doc-name';
import { isValidBundleFilePath } from '@/lib/skill-bundle-paths';
import { skillCopyHost } from '@/lib/skill-scope';
import { writeSkillFile } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { useFileWriteKey } from '@/lib/use-file-write-key';
import { usePageActionPopup } from './page-action-interaction';

export interface SkillFileCreateTarget {
  skill: SkillsListEntry;
  prefix?: string;
}

function bundlePathProblem(trimmed: string): string | null {
  if (/\s/.test(trimmed)) return t`Spaces aren't allowed in the path`;
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '.' || seg === '..'))
    return t`The path can't leave the skill (no . or ..)`;
  if (segments.some((seg) => seg === '')) return t`Empty folder names aren't allowed (//)`;
  if (segments.length === 1 && trimmed.toLowerCase() === 'skill.md')
    return t`SKILL.md is managed by the skill itself — pick another name`;
  if (!isValidBundleFilePath(trimmed)) return t`Use a relative path inside the skill`;
  return null;
}

export function SkillFileCreateDialog({
  target,
  onOpenChange,
}: {
  target: SkillFileCreateTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const { openTarget } = useDocumentContext();
  const inputId = useId();
  const problemId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const write = useFileWriteKey();
  const [saving, setSaving] = useState(false);
  const [taken, setTaken] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-seed only when the target changes, not on every keystroke.
  useEffect(() => {
    setTaken(null);
    if (target) setPath(target.prefix ?? 'references/');
  }, [target?.skill.scope, target?.skill.name, target?.prefix]);

  usePageActionPopup(target !== null);
  if (!target) return null;

  const trimmed = path.trim();
  const incomplete = trimmed === '' || trimmed.endsWith('/');
  const basename = trimmed.split('/').pop() ?? '';
  const effective = basename !== '' && !basename.includes('.') ? `${trimmed}.md` : trimmed;
  const takenMessage =
    taken === effective ? t`A file named ${effective} already exists in this skill.` : null;
  const problem = incomplete ? null : (bundlePathProblem(trimmed) ?? takenMessage);
  const invalid = incomplete || problem !== null;
  const canSave = !invalid && !saving;
  const folderPart = trimmed.includes('/') ? trimmed.split('/').slice(0, -1).join('/') : null;

  async function submit() {
    if (!target || !canSave) return;
    const fileAttempt =
      target.skill.scope === 'project' ? write.begin(target, effective) : undefined;
    if (fileAttempt === null) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    const isMd = /\.mdx?$/i.test(effective);
    const host = skillCopyHost(target.skill);
    const result = await writeSkillFile({
      scope: target.skill.scope,
      ...(fileAttempt === undefined ? {} : { fileAttempt }),
      name: target.skill.name,
      ...(host !== undefined ? { host } : {}),
      path: effective,
      content: isMd
        ? `# ${
            effective
              .split('/')
              .pop()
              ?.replace(/\.mdx?$/i, '') ?? ''
          }\n`
        : '',
      createOnly: true,
    });
    setSaving(false);
    if (fileAttempt !== undefined) write.settleSkillWrite(fileAttempt, result);
    if (!result.ok && result.exists) {
      setTaken(effective);
      inputRef.current?.focus();
      return;
    }
    if (!result.ok) {
      const path = (
        <code className="font-mono" translate="no">
          {escapeNameForDisplay(effective)}
        </code>
      );
      toast.show({
        title: <Trans>Couldn't create {path}.</Trans>,
        description: result.noticeDescription,
        tone: 'error',
      });
      return;
    }
    const path = (
      <code className="font-mono" translate="no">
        {escapeNameForDisplay(result.path)}
      </code>
    );
    toast.show({ title: <Trans>Created {path}</Trans>, tone: 'success' });
    if (isMd && target.skill.scope === 'global') {
      openTarget(
        skillFileNavigationTarget({
          scope: 'global',
          name: target.skill.name,
          path: effective,
          initialView: 'source',
          ...(host !== undefined ? { host } : {}),
        }),
      );
    } else if (isMd) {
      const docName = skillEntryFileLiveDocName(target.skill, effective);
      openTarget({ kind: 'doc', target: docName, docName });
    }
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
            <Trans>New skill file</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              A path inside the skill — any folder works (e.g. references/notes.md). Folders in the
              path are created for you.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={inputId}>
            <Trans>Path</Trans>
          </Label>
          <Input
            id={inputId}
            ref={inputRef}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="references/notes.md"
            aria-invalid={problem !== null}
            aria-describedby={problem !== null ? problemId : undefined}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
          />
          {problem !== null ? (
            <p id={problemId} className="text-destructive text-xs">
              {problem}
            </p>
          ) : incomplete && trimmed !== '' ? (
            <p className="text-muted-foreground text-xs">
              <Trans>Add a file name (e.g. notes.md)</Trans>
            </p>
          ) : effective !== trimmed ? (
            <p className="text-muted-foreground text-xs">
              <Trans>
                Will be created as <span className="font-mono text-foreground/80">{effective}</span>
              </Trans>
            </p>
          ) : folderPart ? (
            <p className="text-muted-foreground text-xs">
              <Trans>
                Creates the <span className="font-mono text-foreground/80">{folderPart}/</span>{' '}
                folder
              </Trans>
            </p>
          ) : null}
          <p role="status" className="sr-only">
            {takenMessage}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={() => void submit()} disabled={!canSave}>
            {saving ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
