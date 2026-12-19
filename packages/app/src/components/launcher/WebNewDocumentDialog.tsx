import { docExtensionOf } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { Trans } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Input } from '@/components/ui/input';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { newDocumentHref, rememberNewDocumentIntent } from '@/lib/new-doc-intent';
import { normalizePathInput } from '@/lib/path-input';
import { pathInputError } from '@/lib/path-input-message';

export interface NewFileBrain {
  readonly brainId: string;
  readonly name: string;
  readonly workspaceName: string;
  readonly path: string | null;
  readonly icon?: ReactNode;
}

function newFileName(typed: string): { ok: true; fileName: string } | { ok: false; error: string } {
  const name = normalizePathInput(typed, 'name');
  if (!name.ok) return { ok: false, error: pathInputError(name) };
  const leaf = docExtensionOf(name.path) === '' ? newPagePath(name.path) : name.path;
  const file = validateDestinationPath(leaf);
  return file.ok ? { ok: true, fileName: file.path } : { ok: false, error: pathInputError(file) };
}

function BrainChoice({
  brain,
  showWorkspaceNames,
}: {
  brain: NewFileBrain;
  showWorkspaceNames: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2 [&_svg:not([class*='text-'])]:text-muted-foreground">
      {brain.icon}
      <span className="truncate">
        {showWorkspaceNames ? `${brain.name} · ${brain.workspaceName}` : brain.name}
      </span>
    </span>
  );
}

export function WebNewDocumentDialog<P extends NewFileBrain>({
  open,
  onOpenChange,
  brains,
  showWorkspaceNames,
  onChoose,
  returnFocusRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  brains: readonly P[];
  showWorkspaceNames: boolean;
  onChoose: (brain: P, href: string) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const brainId = useId();
  const fileNameId = useId();
  const errorId = useId();
  const [selected, setSelected] = useState('');
  const [typedName, setTypedName] = useState('untitled');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setTypedName('untitled');
    setError(null);
  }, [open]);
  const brain = brains.find((candidate) => candidate.brainId === selected) ?? brains[0] ?? null;
  const brainChoices = brains.map((candidate) => ({
    value: candidate.brainId,
    label: <BrainChoice brain={candidate} showWorkspaceNames={showWorkspaceNames} />,
  }));

  function handleContinue() {
    if (!brain?.path) return;
    const named = newFileName(typedName);
    if (!named.ok) {
      setError(named.error);
      return;
    }
    rememberNewDocumentIntent(brain.path, named.fileName);
    onChoose(brain, newDocumentHref(brain.path));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        data-testid="web-new-document-dialog"
        finalFocus={returnFocusRef}
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>New file</Trans>
          </DialogTitle>
          {brains.length === 0 ? null : (
            <DialogDescription>
              <Trans>Choose a brain for the new file.</Trans>
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogBody>
          {brains.length === 0 ? (
            <DialogDescription>
              <Trans>You don't have a brain to add a file to yet.</Trans>
            </DialogDescription>
          ) : (
            <div className="flex flex-col gap-6">
              <div className="flex flex-col gap-2">
                <Label htmlFor={fileNameId}>
                  <Trans>File name</Trans>
                </Label>
                <Input
                  id={fileNameId}
                  value={typedName}
                  onChange={(e) => {
                    setTypedName(e.target.value);
                    setError(null);
                  }}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeCompositionKey(e)) {
                      e.preventDefault();
                      handleContinue();
                    }
                  }}
                  aria-invalid={error === null ? undefined : true}
                  aria-describedby={error === null ? undefined : errorId}
                  data-testid="web-new-document-name"
                />
                {error === null ? null : (
                  <p id={errorId} role="alert" className="text-1sm text-destructive">
                    {error}
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={brainId}>
                  <Trans>Brain</Trans>
                </Label>
                <Select
                  value={brain?.brainId ?? null}
                  items={brainChoices}
                  onValueChange={(next) => {
                    if (next !== null) setSelected(next);
                  }}
                >
                  <SelectTrigger id={brainId} data-testid="web-new-document-project">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {brainChoices.map((choice) => (
                      <SelectItem key={choice.value} value={choice.value}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="button"
            disabled={brain?.path == null}
            onClick={handleContinue}
            data-testid="web-new-document-submit"
          >
            <Trans>Continue</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
