import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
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
import type { DocExtension } from './extension-picker-utils';

interface NewItemDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: 'file' | 'folder';
  initialDir: string;
  suggestedName?: string;
  description?: ReactNode;
  onCreated?: (docName: string) => void;
}

type PathValidationError = 'empty' | 'dotdot' | 'leading-slash' | 'backslash' | 'null-byte';

export function validatePath(value: string): PathValidationError | null {
  if (!value.trim()) return 'empty';
  if (value.includes('..')) return 'dotdot';
  if (value.startsWith('/')) return 'leading-slash';
  if (value.includes('\\')) return 'backslash';
  if (value.includes('\0')) return 'null-byte';
  return null;
}

function pathErrorDescriptor(error: PathValidationError): MessageDescriptor {
  switch (error) {
    case 'empty':
      return msg`Name cannot be empty`;
    case 'dotdot':
      return msg`Path cannot contain ".."`;
    case 'leading-slash':
      return msg`Path cannot start with "/"`;
    case 'backslash':
      return msg`Path cannot contain backslashes`;
    case 'null-byte':
      return msg`Path cannot contain null bytes`;
  }
}

export function ensureMdExtension(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return name;
  return `${name}.md`;
}

export function composeNewItemPath(args: {
  kind: 'file' | 'folder';
  initialDir: string;
  fileName: string;
  fileExtension?: DocExtension;
  folderName?: string;
}): string {
  const file = createdFileName(args.fileName, args.fileExtension);
  if (args.kind === 'folder') {
    const folder = (args.folderName ?? '').trim();
    const base = args.initialDir ? `${args.initialDir}/${folder}` : folder;
    return `${base}/${file}`;
  }
  return args.initialDir ? `${args.initialDir}/${file}` : file;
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

  function composePath(): string {
    return composeNewItemPath({
      kind,
      initialDir,
      fileName,
      folderName,
    });
  }

  function getClientError(): { message: string; field: 'folder' | 'file' } | null {
    if (kind === 'folder') {
      const folderErr = validatePath(folderName.trim());
      if (folderErr) {
        const detail = t(pathErrorDescriptor(folderErr));
        return { message: t`Folder name: ${detail}`, field: 'folder' };
      }
    }
    const fileErr = validatePath(fileName.trim());
    if (fileErr) return { message: t(pathErrorDescriptor(fileErr)), field: 'file' };
    return null;
  }

  const isSubmitDisabled = busy || !fileName.trim() || (kind === 'folder' && !folderName.trim());

  async function handleCreate() {
    const clientError = getClientError();
    if (clientError) {
      setError(clientError.message);
      setErrorField(clientError.field);
      return;
    }

    setBusy(true);
    setError(null);
    setErrorField(null);
    const path = composePath();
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
    openCreatedPage(
      result.docName,
      storedDocumentPath(path),
      addPage,
      createStartedInScopeGeneration,
    );
    onCreated?.(result.docName);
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
                  error && (errorField === 'folder' || errorField === 'form') ? errorId : undefined
                }
                aria-invalid={
                  error && (errorField === 'folder' || errorField === 'form') ? true : undefined
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const folderErr = validatePath(folderName.trim());
                    if (folderErr) {
                      const detail = t(pathErrorDescriptor(folderErr));
                      setError(t`Folder name: ${detail}`);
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
                error && (errorField === 'file' || errorField === 'form') ? errorId : undefined
              }
              aria-invalid={
                error && (errorField === 'file' || errorField === 'form') ? true : undefined
              }
              onFocus={(e) => selectBasename(e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isSubmitDisabled) void handleCreate();
              }}
            />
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
