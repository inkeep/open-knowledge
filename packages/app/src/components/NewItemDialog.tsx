import type { DocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { showFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
import { usePageList } from '@/components/PageListContext';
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
import { Input } from '@/components/ui/input';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import {
  createdFileName,
  createPageErrorMessage,
  openCreatedPage,
  showCreatePageError,
} from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import {
  isEditableShortcutTarget,
  matchesKeyboardShortcut,
  type ShortcutEventLike,
  type ShortcutPlatform,
} from '@/lib/keyboard-shortcuts';
import { normalizePathInput } from '@/lib/path-input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';

interface NewItemDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: 'file' | 'folder';
  initialDir: string;
  suggestedName?: string;
  description?: ReactNode;
  onCreated?: (documentPath: string) => void;
}

export function newItemDestination(args: {
  kind: 'file' | 'folder';
  initialDir: string;
  fileName: string;
  fileExtension?: DocExtension;
  folderName?: string;
}) {
  let dir = args.initialDir;
  if (args.kind === 'folder') {
    const folder = normalizePathInput(args.folderName ?? '', 'path', 'folder');
    if (!folder.ok) return { ...folder, field: 'folder' as const };
    dir = dir ? `${dir}/${folder.path}` : folder.path;
  }
  const file = normalizePathInput(args.fileName, 'path');
  if (!file.ok) return { ...file, field: 'file' as const };
  const leaf = createdFileName(file.path, args.fileExtension);
  const final = validateDestinationPath(dir ? `${dir}/${leaf}` : leaf);
  return final.ok ? final : { ...final, field: 'file' as const };
}

export function isNewItemShortcut(e: ShortcutEventLike, platform?: ShortcutPlatform): boolean {
  if (isEditableShortcutTarget(e.target)) return false;
  return matchesKeyboardShortcut(e, 'new-item', platform);
}

function selectBasename(input: HTMLInputElement) {
  const value = input.value;
  const dotIndex = value.lastIndexOf('.');
  if (dotIndex > 0) {
    input.setSelectionRange(0, dotIndex);
  } else {
    input.select();
  }
}

export function NewItemDialog({
  open,
  onOpenChange,
  kind,
  initialDir,
  suggestedName,
  description,
  onCreated,
}: NewItemDialogProps) {
  const { t } = useLingui();
  const { addPage } = usePageList();
  const [fileName, setFileName] = useState('');
  const [folderName, setFolderName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorField, setErrorField] = useState<'folder' | 'file' | 'form' | null>(null);
  const errorId = useId();
  const hintId = useId();
  const folderInputId = useId();
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      setErrorField(null);
      setBusy(false);
      setFolderName('');
      setFileName(kind === 'file' ? (suggestedName ?? 'untitled') : 'index');
    }
  }, [open, kind, suggestedName]);

  function handleFileNameChange(next: string) {
    setFileName(next);
    setError(null);
  }

  const destination = newItemDestination({ kind, initialDir, fileName, folderName });
  const typedPath = [initialDir, kind === 'folder' ? folderName : '', fileName]
    .filter(Boolean)
    .join('/');
  const hint = destination.ok
    ? pathInputHint(destination.path, typedPath !== destination.path)
    : null;
  const isSubmitDisabled = busy || !fileName.trim() || (kind === 'folder' && !folderName.trim());

  async function handleCreate() {
    if (!destination.ok) {
      setError(pathInputError(destination));
      setErrorField(destination.field);
      return;
    }

    setBusy(true);
    setError(null);
    setErrorField(null);
    const { path } = destination;
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    const result = await createPageRequest({ path });
    setBusy(false);
    if (
      !result.ok &&
      (result.error.kind === 'unconfirmed' ||
        (result.error.kind === 'http' && result.error.outOfStorage === true))
    ) {
      onOpenChange(false);
      showCreatePageError(result.error);
      return;
    }
    if (!result.ok) {
      const message = createPageErrorMessage(result.error);
      setError(message);
      setErrorField('form');
      showFailureToast(message);
      return;
    }
    onOpenChange(false);
    openCreatedPage(result.path, addPage, createStartedInScopeGeneration);
    onCreated?.(result.path);
  }

  const dirDisplay = initialDir || t`(root)`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-ok-layer-spawned="">
        <DialogHeader>
          <DialogTitle>
            {kind === 'file' ? <Trans>New file</Trans> : <Trans>New folder</Trans>}
          </DialogTitle>
          <DialogDescription>
            {description ?? (
              <Trans>
                Create in <span className="font-medium text-foreground">{dirDisplay}</span>
              </Trans>
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-6 pb-2">
          {kind === 'folder' && (
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium" htmlFor={folderInputId}>
                <Trans>Folder name</Trans>
              </label>
              <Input
                ref={folderInputRef}
                id={folderInputId}
                value={folderName}
                onChange={(e) => {
                  setFolderName(e.target.value);
                  setError(null);
                }}
                placeholder="folder-name"
                autoFocus
                aria-describedby={
                  error && (errorField === 'folder' || errorField === 'form') ? errorId : hintId
                }
                aria-invalid={
                  error && (errorField === 'folder' || errorField === 'form') ? true : undefined
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (!destination.ok && destination.field === 'folder') {
                      setError(pathInputError(destination));
                      setErrorField('folder');
                      return;
                    }
                    fileInputRef.current?.focus();
                  }
                }}
              />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <label className="text-sm font-medium" htmlFor={fileInputId}>
              {kind === 'folder' ? <Trans>First file name</Trans> : <Trans>File name</Trans>}
            </label>
            <Input
              ref={fileInputRef}
              id={fileInputId}
              value={fileName}
              onChange={(e) => handleFileNameChange(e.target.value)}
              placeholder="my-note"
              autoFocus={kind === 'file'}
              aria-describedby={
                error && (errorField === 'file' || errorField === 'form') ? errorId : hintId
              }
              aria-invalid={
                error && (errorField === 'file' || errorField === 'form') ? true : undefined
              }
              onFocus={(e) => selectBasename(e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isSubmitDisabled) void handleCreate();
              }}
            />
            <p
              id={hintId}
              role="status"
              className="wrap-anywhere text-muted-foreground text-sm empty:sr-only"
            >
              {error ? null : hint}
            </p>
            {error && (
              <DialogFailureMessage copyable={errorField === 'form'}>
                <p id={errorId} role="alert" className="text-1sm text-destructive">
                  {error}
                </p>
              </DialogFailureMessage>
            )}
          </div>
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={handleCreate} disabled={isSubmitDisabled}>
            {busy ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
