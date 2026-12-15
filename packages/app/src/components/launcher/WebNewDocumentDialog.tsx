import { Trans } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useId, useState } from 'react';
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
import { newDocumentHref, rememberNewDocumentIntent } from '@/lib/new-doc-intent';

export interface NewFileBrain {
  readonly brainId: string;
  readonly name: string;
  readonly workspaceName: string;
  readonly path: string | null;
  readonly icon?: ReactNode;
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
  const [selected, setSelected] = useState('');
  const brain = brains.find((candidate) => candidate.brainId === selected) ?? brains[0] ?? null;
  const brainChoices = brains.map((candidate) => ({
    value: candidate.brainId,
    label: <BrainChoice brain={candidate} showWorkspaceNames={showWorkspaceNames} />,
  }));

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
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="button"
            disabled={brain?.path == null}
            onClick={() => {
              if (!brain?.path) return;
              rememberNewDocumentIntent(brain.path);
              onChoose(brain, newDocumentHref(brain.path));
            }}
            data-testid="web-new-document-submit"
          >
            <Trans>Continue</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
