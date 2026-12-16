import { Trans } from '@lingui/react/macro';
import { useId, useState } from 'react';
import { inlineDestination } from '@/components/file-tree-rename-validation';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';

interface FileTargetRenameDialogProps {
  currentName: string;
  isFolder: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (nextName: string) => void;
}

export function FileTargetRenameDialog({
  currentName,
  isFolder,
  open,
  onOpenChange,
  onSave,
}: FileTargetRenameDialogProps) {
  const [name, setName] = useState(currentName);
  const hintId = useId();
  const result = inlineDestination(currentName, name, isFolder);
  const canSave = result.ok && result.path !== currentName;
  const hint = result.ok
    ? pathInputHint(result.path, result.path !== name)
    : pathInputError(result);

  function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    onOpenChange(false);
    onSave(result.path);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form className="flex flex-col gap-6" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              <Trans>Rename</Trans>
            </DialogTitle>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="file-target-rename-name">
                <Trans>Name</Trans>
              </FieldLabel>
              <Input
                id="file-target-rename-name"
                autoFocus
                aria-invalid={!result.ok}
                aria-describedby={hintId}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
              <p
                id={hintId}
                role="status"
                className={
                  result.ok
                    ? 'wrap-anywhere text-muted-foreground text-sm empty:sr-only'
                    : 'wrap-anywhere text-destructive text-sm empty:sr-only'
                }
              >
                {hint}
              </p>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!canSave}>
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
