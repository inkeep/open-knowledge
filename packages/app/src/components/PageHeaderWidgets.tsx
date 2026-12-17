// oxlint-disable ok/no-raw-html-interactive-element -- matches the existing PropertyWidgets.tsx posture — raw `<input>` is the typed-input affordance shared across every frontmatter widget; migrating to shadcn `<Input>` is the file-wide pre-rule backlog described in PropertyWidgets.tsx's top-of-file ignore comment.

import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { useLingui } from '@lingui/react/macro';
import { ImagePlus, Smile, Upload, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { heldControlProps, type WriteHoldNotice } from '@/components/BrainOpenStatus';
import { FrimousseEmojiPicker } from '@/components/emoji-picker';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { PickedCoverImage } from '@/components/PickedCoverImage';
import type { CommonWidgetProps } from '@/components/PropertyWidgets';
import {
  isPageCoverKey,
  type PageCoverKey,
  pageCoverAssetPath,
  pageIconAssetPath,
  resolvePageCover,
  resolvePageIcon,
} from '@/components/page-header-utils';
import {
  type PageCoverPick,
  type PageCoverScope,
  pickPageCover,
  usePendingCoverPreview,
} from '@/components/pending-page-covers';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { useHeldAssetLinkFor } from '@/editor/components/asset-render-source';
import { type AssetVersion, useAssetVersion } from '@/editor/components/asset-upload-view';
import { uploadsWhileSettingUpMessage } from '@/editor/image-upload/upload-admission';
import { useUploadAction } from '@/editor/image-upload/use-upload-action';
import { useFileOpsCapabilities, useFileOpsWaitForSetup } from '@/lib/file-ops-capability-store';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { cn } from '@/lib/utils';

export function PageIconWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
}: CommonWidgetProps<string>) {
  const { t } = useLingui();
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);
  const revertingRef = useRef(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!focusedRef.current) setDraft(value);
  }, [value]);

  const iconPath = pageIconAssetPath(draft);
  const iconVersion = useAssetVersion(iconPath);
  const resolved = resolvePageIcon(draft, iconVersion);

  return (
    <div className="flex w-full items-center gap-2">
      <input
        type="text"
        data-testid="page-icon-widget"
        data-key={keyName}
        value={draft}
        readOnly={readOnly}
        placeholder={t`📝 or assets/icon.png`}
        aria-label={t`${keyName} value`}
        className="flex-1 min-h-7 border-transparent bg-transparent px-2 py-1 text-sm leading-tight shadow-none outline-none placeholder:text-muted-foreground/60 focus-visible:border-transparent focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-0 rounded-sm dark:bg-transparent dark:focus-visible:bg-muted"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onBlur={() => {
          focusedRef.current = false;
          if (revertingRef.current) {
            revertingRef.current = false;
            return;
          }
          if (draft !== value) onCommit(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            if (draft !== value) onCommit(draft);
            (e.currentTarget as HTMLInputElement).blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            revertingRef.current = true;
            setDraft(value);
            (e.currentTarget as HTMLInputElement).blur();
          }
        }}
      />
      {readOnly ? (
        <span
          data-testid="page-icon-preview"
          data-kind={resolved.kind}
          className={cn(
            'flex h-7 w-7 flex-none items-center justify-center rounded-sm text-base',
            resolved.kind === 'unsupported' && 'text-muted-foreground/60',
          )}
        >
          <PageIconPreviewContent resolved={resolved} assetPath={iconPath} version={iconVersion} />
        </span>
      ) : (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t`Open emoji picker for ${keyName}`}
                data-testid="page-icon-preview"
                data-kind={resolved.kind}
                className={cn(
                  'flex h-7 w-7 flex-none items-center justify-center rounded-sm text-base transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  resolved.kind === 'unsupported' && 'text-muted-foreground/60',
                )}
              />
            }
          >
            <PageIconPreviewContent
              resolved={resolved}
              assetPath={iconPath}
              version={iconVersion}
            />
          </PopoverTrigger>
          <PopoverContent className="w-auto p-0" align="end" aria-label={t`Emoji picker`}>
            <FrimousseEmojiPicker
              onSelect={(emoji) => {
                setDraft(emoji);
                onCommit(emoji);
                setPickerOpen(false);
              }}
            />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

const NO_COVER_KEY: readonly PageCoverKey[] = [];

export function PageCoverWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
  coverScope = null,
}: CommonWidgetProps<string> & { coverScope?: PageCoverScope | null }) {
  const { t, i18n } = useLingui();
  const [draft, setDraft] = useState(value);
  const pickRef = useRef<PageCoverPick | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const focusedRef = useRef(false);
  const revertingRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) setDraft(value);
  }, [value]);

  const fileOps = useFileOpsCapabilities();
  const uploadsHeld = useFileOpsWaitForSetup();
  const heldNoteId = useId();
  const uploadsHold: WriteHoldNotice | null = uploadsHeld
    ? { reason: uploadsWhileSettingUpMessage(), reasonId: heldNoteId }
    : null;
  const coverKey = coverScope !== null && isPageCoverKey(keyName) ? keyName : null;
  const preview = usePendingCoverPreview(
    coverKey === null ? null : (coverScope?.documentPath ?? null),
    coverKey === null ? NO_COVER_KEY : [coverKey],
    { [keyName]: value },
  );
  const shownValue = preview?.kind === 'handing-off' ? preview.url : draft;
  const coverPath = pageCoverAssetPath(shownValue);
  const coverVersion = useAssetVersion(coverPath);
  const resolved = resolvePageCover(shownValue, coverVersion);
  const action = useUploadAction({
    entry: 'cover',
    value,
    accept: ALLOWED_IMAGE_MIME_TYPES,
    onUploaded: onCommit,
    keepAnswer: () => pickRef.current?.stillPicked() ?? true,
  });
  const uploading = action.busy;
  const waiting = action.state.kind === 'waiting';
  const busyControlProps: { 'aria-disabled'?: true } = uploading ? { 'aria-disabled': true } : {};

  async function handleFile(file: File) {
    action.dismiss();
    if (uploadsHeld) return;
    if (!fileOps.upload) {
      action.refuse(t`Cover images can't be uploaded on this server.`);
      return;
    }
    const pick =
      coverScope === null || coverKey === null ? null : pickPageCover(coverScope, coverKey, file);
    pickRef.current = pick;
    const url = await action.upload(file);
    if (url === undefined) {
      pick?.withdraw();
      return;
    }
    setDraft(url);
    pick?.uploaded(url);
  }

  function replaceCover(next: string) {
    if (uploading) action.abandon();
    pickRef.current?.withdraw();
    pickRef.current = null;
    onCommit(next);
  }

  function pickFile() {
    if (uploadsHeld || uploading) return;
    if (!fileOps.upload) {
      action.refuse(t`Cover images can't be uploaded on this server.`);
      return;
    }
    action.dismiss();
    if (refuseOverStorageLimit(['upload'])) return;
    fileInputRef.current?.click();
  }

  function clearCover() {
    setDraft('');
    replaceCover('');
    action.dismiss();
  }

  return (
    <div className="flex w-full flex-col gap-1">
      <div className="flex w-full items-center gap-2">
        <input
          type="text"
          data-testid="page-cover-widget"
          data-key={keyName}
          value={draft}
          readOnly={readOnly}
          placeholder={t`Paste image URL or click upload`}
          aria-label={t`${keyName} value`}
          aria-describedby={uploadsHeld ? heldNoteId : undefined}
          className="flex-1 min-h-7 border-transparent bg-transparent px-2 py-1 text-sm leading-tight shadow-none outline-none placeholder:text-muted-foreground/60 focus-visible:border-transparent focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-0 rounded-sm dark:bg-transparent dark:focus-visible:bg-muted"
          onChange={(e) => setDraft(e.target.value)}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onBlur={() => {
            focusedRef.current = false;
            if (revertingRef.current) {
              revertingRef.current = false;
              return;
            }
            if (draft !== value) replaceCover(draft);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              if (draft !== value) replaceCover(draft);
              (e.currentTarget as HTMLInputElement).blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              revertingRef.current = true;
              setDraft(value);
              (e.currentTarget as HTMLInputElement).blur();
            }
          }}
        />
        {readOnly ? (
          <span
            data-testid="page-cover-preview"
            data-kind={resolved.kind}
            className={cn(
              'flex h-7 w-12 flex-none items-center justify-center overflow-hidden rounded-sm text-xs',
              resolved.kind === 'unsupported' && 'text-muted-foreground/60',
            )}
          >
            <PageCoverPreviewContent
              resolved={resolved}
              assetPath={coverPath}
              version={coverVersion}
            />
          </span>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={uploading ? t`Uploading ${keyName}` : t`Upload ${keyName}`}
              {...heldControlProps(uploadsHold)}
              {...busyControlProps}
              onClick={pickFile}
              data-testid="page-cover-upload"
              className="aria-disabled:opacity-50"
            >
              {uploading ? (
                <Upload className="size-4 motion-safe:animate-pulse" />
              ) : (
                <ImagePlus className="size-4" />
              )}
            </Button>
            <button
              type="button"
              aria-label={t`Replace ${keyName}`}
              {...heldControlProps(uploadsHold)}
              {...busyControlProps}
              data-testid="page-cover-preview"
              data-kind={preview === null ? resolved.kind : 'picked'}
              onClick={pickFile}
              className={cn(
                'relative flex h-7 w-12 flex-none items-center justify-center overflow-hidden rounded-sm text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-50 aria-disabled:hover:bg-transparent',
                preview === null && resolved.kind === 'unsupported' && 'text-muted-foreground/60',
              )}
            >
              {preview?.kind === 'picked' ? null : (
                <PageCoverPreviewContent
                  resolved={resolved}
                  assetPath={coverPath}
                  version={coverVersion}
                  onSettled={preview?.handedOff}
                />
              )}
              {preview === null ? null : (
                <PickedCoverImage
                  file={preview.file}
                  className={cn(
                    'h-full w-full object-cover',
                    preview.kind === 'handing-off' && 'absolute inset-0',
                  )}
                />
              )}
            </button>
            {resolved.kind !== 'unsupported' && draft !== '' ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t`Clear ${keyName}`}
                onClick={clearCover}
                data-testid="page-cover-clear"
              >
                <X className="size-4" />
              </Button>
            ) : null}
            <input
              ref={fileInputRef}
              type="file"
              accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.currentTarget.value = '';
                if (file) void handleFile(file);
              }}
            />
          </>
        )}
      </div>
      <div
        className={waiting ? 'text-muted-foreground text-xs' : 'sr-only'}
        role="status"
        data-page-cover-status=""
        data-testid={waiting ? 'page-cover-waiting' : undefined}
      >
        {waiting ? i18n._(WAITING_TO_UPLOAD_MESSAGE) : null}
      </div>
      {uploadsHold !== null ? (
        <div id={uploadsHold.reasonId} className="text-muted-foreground text-xs">
          {uploadsHold.reason}
        </div>
      ) : null}
      {action.state.kind === 'failed' ? (
        <div className="text-destructive text-xs" role="alert">
          {action.state.message}
        </div>
      ) : null}
    </div>
  );
}

interface PreviewSource {
  readonly assetPath: string | null;
  readonly version: AssetVersion;
}

function PageIconPreviewContent({
  resolved,
  assetPath,
  version,
}: PreviewSource & { resolved: ReturnType<typeof resolvePageIcon> }) {
  const link = useHeldAssetLinkFor(resolved.kind === 'path' ? assetPath : null, version);
  if (resolved.kind === 'emoji') {
    return <span>{resolved.value}</span>;
  }
  if ((resolved.kind === 'url' || resolved.kind === 'path') && !link?.failed) {
    return (
      <img
        key={link?.attempt}
        src={link ? link.src : resolved.value}
        onLoad={link ? (event) => link.loaded(event.currentTarget.src) : undefined}
        onError={link ? (event) => link.loadFailed(event.currentTarget.src) : undefined}
        alt=""
        className="h-full w-full rounded-md object-cover"
        draggable={false}
        referrerPolicy="no-referrer"
      />
    );
  }
  return <Smile className="size-4" aria-hidden />;
}

function PageCoverPreviewContent({
  resolved,
  assetPath,
  version,
  onSettled,
}: PreviewSource & { resolved: ReturnType<typeof resolvePageCover>; onSettled?: () => void }) {
  const link = useHeldAssetLinkFor(resolved.kind === 'path' ? assetPath : null, version);
  const coverFailed = link?.failed === true;

  useEffect(() => {
    if (coverFailed) onSettled?.();
  }, [coverFailed, onSettled]);

  if ((resolved.kind === 'url' || resolved.kind === 'path') && !link?.failed) {
    return (
      <img
        key={link?.attempt}
        src={link ? link.src : resolved.value}
        onLoad={(event) => {
          link?.loaded(event.currentTarget.src);
          onSettled?.();
        }}
        onError={(event) => {
          link?.loadFailed(event.currentTarget.src);
          if (link === null) onSettled?.();
        }}
        alt=""
        className="h-full w-full object-cover"
        draggable={false}
        referrerPolicy="no-referrer"
      />
    );
  }
  return <ImagePlus className="size-4" aria-hidden />;
}
