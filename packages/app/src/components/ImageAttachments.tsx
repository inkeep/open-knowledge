import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Paperclip, X } from 'lucide-react';
import {
  type ClipboardEvent,
  type ComponentProps,
  type DragEvent,
  type FC,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import { collectImageFiles } from '@/lib/acp/image-attachment';
import {
  ACCEPTED_IMAGE_TYPES,
  formatFileSize,
  type ImageAttachmentProblem,
  imageAttachmentsProblem,
  MAX_IMAGE_ATTACHMENTS,
} from '@/lib/image-attachments';

const MAX_ATTACHMENTS = MAX_IMAGE_ATTACHMENTS;

import { cn } from '@/lib/utils';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from './ui/base-attachment';
import { Button } from './ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './ui/base-dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/base-tooltip';
import { Input } from './ui/input';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from './ui/input-group';
import { Textarea } from './ui/textarea';

const ImageAttachmentPreview: FC<{ file: File }> = ({ file }) => {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return url ? <img src={url} alt="" className="size-full object-cover" /> : null;
};

interface ImageAttachmentPickerProps {
  files: readonly File[];
  onPick: (picked: FileList | null) => void;
  disabled?: boolean;
  describedBy?: string;
  className?: string;
}

const ImageAttachmentPicker: FC<ImageAttachmentPickerProps> = ({
  files,
  onPick,
  disabled = false,
  describedBy,
  className,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const atMax = files.length >= MAX_ATTACHMENTS;
  const blocked = disabled || atMax;
  return (
    <>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            render={
              <span className={cn('inline-flex', blocked && 'cursor-not-allowed', className)} />
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={blocked}
              aria-describedby={describedBy}
              data-attachment-drop=""
              onClick={() => fileInputRef.current?.click()}
              className="size-7 text-muted-foreground"
            >
              <Paperclip className="size-4" />
              <span className="sr-only">
                <Trans>Attach images</Trans>
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {atMax ? (
              <Trans>Maximum {MAX_ATTACHMENTS} attachments</Trans>
            ) : (
              <Trans>Attach images</Trans>
            )}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <Input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_IMAGE_TYPES.join(',')}
        multiple
        className="hidden"
        onChange={(e) => {
          onPick(e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );
};

export interface AttachmentTileProps {
  media: ReactNode;
  title: ReactNode;
  description: ReactNode;
  previewLabel: string;
  preview: ReactNode;
  removeLabel: string;
  onRemove: () => void;
  disabled?: boolean;
  focusAfterRemove?: 'neighbour' | 'owner';
  'data-attachment'?: string;
  'data-consent-item'?: string;
}

export function AttachmentTile({
  media,
  title,
  description,
  previewLabel,
  preview,
  removeLabel,
  onRemove,
  disabled = false,
  focusAfterRemove = 'neighbour',
  'data-attachment': kind,
  'data-consent-item': consentItem,
}: AttachmentTileProps) {
  return (
    <Attachment
      size="xs"
      className="max-w-60 min-w-0 gap-2.5 bg-background"
      data-attachment={kind}
      data-consent-item={consentItem}
      data-focus-after-remove={focusAfterRemove}
    >
      <AttachmentMedia
        variant="image"
        className="aspect-[24/17] w-12! rounded-sm! border bg-muted/50 *:[img]:aspect-auto *:[img]:size-full *:[img]:object-cover *:[video]:size-full *:[video]:object-cover"
      >
        {media}
      </AttachmentMedia>
      <Dialog>
        <DialogTrigger render={<AttachmentTrigger aria-label={previewLabel} />} />
        {preview}
      </Dialog>
      <AttachmentContent>
        <AttachmentTitle className="text-1sm">{title}</AttachmentTitle>
        <AttachmentDescription>{description}</AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction
          type="button"
          aria-label={removeLabel}
          disabled={disabled}
          onClick={onRemove}
        >
          <X className="size-3.5" />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  );
}

const ImageAttachmentTile: FC<{ file: File; onRemove: () => void; disabled: boolean }> = ({
  file,
  onRemove,
  disabled,
}) => {
  const { t } = useLingui();
  return (
    <AttachmentTile
      data-attachment="image"
      media={<ImageAttachmentPreview file={file} />}
      title={file.name}
      description={formatFileSize(file.size)}
      previewLabel={t`Enlarge ${file.name}`}
      preview={
        <DialogContent className="sm:max-w-5xl">
          <DialogHeader
            // oxlint-disable-next-line ok/no-physical-direction-utility -- Matches the shared dialog close button's physical right-2 position, including RTL.
            className="pr-6"
          >
            <DialogTitle>{file.name}</DialogTitle>
            <DialogDescription>
              <Trans>Not redacted. Check the image before sharing.</Trans>
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="max-h-[70dvh] [&_img]:object-contain">
              <ImageAttachmentPreview file={file} />
            </div>
          </DialogBody>
        </DialogContent>
      }
      removeLabel={t`Remove ${file.name}`}
      onRemove={onRemove}
      disabled={disabled}
    />
  );
};

interface ImageAttachmentListProps {
  files: readonly File[];
  onChange: (files: File[]) => void;
  error?: ReactNode;
  leading?: ReactNode;
}

const ImageAttachmentList: FC<ImageAttachmentListProps> = ({
  files,
  onChange,
  error = null,
  leading = null,
}) => {
  const { t } = useLingui();
  const hasLeading = leading !== null && leading !== false;
  if (files.length === 0 && error === null && !hasLeading) return null;
  return (
    <>
      {(files.length > 0 || hasLeading) && (
        <AttachmentGroup>
          {leading}
          {files.map((file, index) => (
            <Attachment key={`${file.name}:${file.size}`} size="xs">
              <AttachmentMedia variant="image">
                <ImageAttachmentPreview file={file} />
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle>{file.name}</AttachmentTitle>
                <AttachmentDescription>{formatFileSize(file.size)}</AttachmentDescription>
              </AttachmentContent>
              <AttachmentActions>
                <AttachmentAction
                  type="button"
                  aria-label={t`Remove ${file.name}`}
                  onClick={() => onChange(files.filter((_, i) => i !== index))}
                >
                  <X className="size-3.5" />
                </AttachmentAction>
              </AttachmentActions>
            </Attachment>
          ))}
        </AttachmentGroup>
      )}
      {error !== null && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </>
  );
};

function useImageAttachmentProblemMessage(): (
  problem: ImageAttachmentProblem | null,
) => string | null {
  const { t } = useLingui();
  return (problem) => {
    if (problem === null) return null;
    if (problem === 'count') return t`You can attach up to ${MAX_ATTACHMENTS} images.`;
    if (problem === 'type') return t`Only PNG, JPEG, or WebP images are allowed.`;
    return t`Attachments must total under 3 MB.`;
  };
}

function ImageAttachmentAnnouncer({ count }: { count: number }) {
  return (
    <span role="status" className="sr-only">
      {count > 0 && (
        <span>
          <Plural value={count} one="# image attached" other="# images attached" />
        </span>
      )}
    </span>
  );
}

export interface ImageAttachmentIntake {
  files: readonly File[];
  setFiles: (files: File[]) => void;
  disabled: boolean;
  add: (picked: ArrayLike<File> | null) => void;
  clearProblem: () => void;
  problem: ImageAttachmentProblem | null;
  dragging: boolean;
  onPaste: (event: ClipboardEvent<HTMLElement>) => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}

export function useImageAttachmentIntake({
  files,
  onChange,
  disabled,
}: {
  files: readonly File[];
  onChange: (files: File[]) => void;
  disabled: boolean;
}): ImageAttachmentIntake {
  const [dragging, setDragging] = useState(false);
  const [rejection, setRejection] = useState<{
    files: readonly File[];
    problem: ImageAttachmentProblem;
  } | null>(null);

  function add(picked: ArrayLike<File> | null) {
    if (disabled || picked === null || picked.length === 0) return;
    const unique = new Map(files.map((file) => [`${file.name}:${file.size}`, file]));
    for (const file of Array.from(picked)) unique.set(`${file.name}:${file.size}`, file);
    const next = [...unique.values()];
    const error = imageAttachmentsProblem(next);
    setRejection(error === null ? null : { files, problem: error });
    if (error === null) onChange(next);
  }

  return {
    files,
    setFiles: onChange,
    disabled,
    add,
    clearProblem: () => setRejection(null),
    problem: rejection?.files === files ? rejection.problem : null,
    dragging: dragging && !disabled,
    onPaste(event) {
      if (disabled) return;
      if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      const pasted = collectImageFiles(event.clipboardData);
      if (pasted.length === 0) return;
      event.preventDefault();
      add(pasted);
    },
    onDragOver(event) {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
      if (!disabled) setDragging(true);
    },
    onDragLeave(event) {
      if (
        !(event.relatedTarget instanceof Node) ||
        !event.currentTarget.contains(event.relatedTarget)
      )
        setDragging(false);
    },
    onDrop(event) {
      setDragging(false);
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      add(event.dataTransfer.files);
    },
  };
}

export interface ImageAttachmentTextareaProps
  extends Omit<
    ComponentProps<typeof Textarea>,
    'disabled' | 'onDragOver' | 'onDragLeave' | 'onDrop'
  > {
  intake: ImageAttachmentIntake;
  error?: string | null;
  intro?: ReactNode;
  hint?: ReactNode;
  leadingAttachments?: ReactNode;
  tools?: ReactNode;
  layout?: 'chips' | 'composer';
}

function focusComposerText(event: MouseEvent<HTMLDivElement>) {
  const target = event.target;
  if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
  if (target.closest('button')) return;
  event.preventDefault();
  event.currentTarget.parentElement?.querySelector('textarea')?.focus();
}

export function ImageAttachmentTextarea({
  intake,
  error = null,
  intro,
  hint,
  leadingAttachments = null,
  tools = null,
  layout = 'chips',
  className,
  'aria-describedby': describedBy,
  ...textareaProps
}: ImageAttachmentTextareaProps) {
  const hintId = useId();
  const problemMessage = useImageAttachmentProblemMessage();
  const tileGridRef = useRef<HTMLDivElement>(null);
  const removedTile = useRef<{ action: Element; index: number } | null>(null);

  function noteTileRemoval(event: MouseEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element)) return;
    const action = event.target.closest('[data-slot=attachment-action]');
    const tiles = [...event.currentTarget.querySelectorAll('[data-slot=attachment]')];
    const index = tiles.findIndex((tile) => action !== null && tile.contains(action));
    const ownsFocus = tiles[index]?.getAttribute('data-focus-after-remove') === 'owner';
    removedTile.current = action === null || index < 0 || ownsFocus ? null : { action, index };
  }

  useLayoutEffect(() => {
    const removed = removedTile.current;
    const grid = tileGridRef.current;
    if (removed === null || grid === null || removed.action.isConnected) return;
    removedTile.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const tiles = [...grid.querySelectorAll('[data-slot=attachment]')];
    const neighbour = tiles[Math.min(removed.index, tiles.length - 1)];
    const target =
      neighbour?.querySelector<HTMLElement>('[data-slot=attachment-action]') ??
      grid.querySelector<HTMLElement>('[data-attachment-drop]');
    target?.focus();
  });
  const describedByIds = [describedBy, hintId].filter(Boolean).join(' ');
  const problem =
    error ??
    (intake.problem === null ? null : (
      <>
        <Trans>No images added.</Trans> <span>{problemMessage(intake.problem)}</span>
      </>
    ));
  const hintLine = (
    <p
      id={hintId}
      className={cn('text-muted-foreground', layout === 'composer' ? 'text-1sm' : 'text-xs')}
    >
      {intro ?? <Trans>Drop, paste, or attach up to {MAX_ATTACHMENTS} images.</Trans>}
      {hint !== undefined && <> {hint}</>}
    </p>
  );
  if (layout === 'composer')
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <InputGroup
          ref={tileGridRef}
          onClickCapture={noteTileRemoval}
          onDragOver={intake.onDragOver}
          onDragLeave={intake.onDragLeave}
          onDrop={intake.onDrop}
          className={cn(
            'has-disabled:bg-transparent has-disabled:opacity-100 dark:has-disabled:bg-input/30',
            intake.dragging && 'border-primary bg-primary/5',
          )}
        >
          <InputGroupTextarea
            {...textareaProps}
            disabled={intake.disabled}
            aria-describedby={describedByIds}
            className={cn('px-2.5', className)}
          />
          <InputGroupAddon
            align="block-end"
            className="cursor-default items-end gap-2 px-1.5 pb-1.5 font-normal"
            onMouseDown={focusComposerText}
          >
            <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
              {leadingAttachments}
              {intake.files.map((file, index) => (
                <ImageAttachmentTile
                  key={`${file.name}:${file.size}`}
                  file={file}
                  disabled={intake.disabled}
                  onRemove={() => intake.setFiles(intake.files.filter((_, i) => i !== index))}
                />
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <ImageAttachmentPicker
                files={intake.files}
                onPick={intake.add}
                disabled={intake.disabled}
                describedBy={hintId}
              />
              {tools}
            </div>
          </InputGroupAddon>
          <ImageAttachmentAnnouncer count={intake.files.length} />
        </InputGroup>
        {hintLine}
        <ImageAttachmentList files={[]} onChange={intake.setFiles} error={problem} />
      </div>
    );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- file drop target only; keyboard users paste or use the attach button.
        className="relative"
        onDragOver={intake.onDragOver}
        onDragLeave={intake.onDragLeave}
        onDrop={intake.onDrop}
      >
        <Textarea
          {...textareaProps}
          disabled={intake.disabled}
          aria-describedby={describedByIds}
          className={cn(
            'resize-none pb-9',
            className,
            intake.dragging && 'border-primary bg-primary/5',
          )}
        />
        <div className="absolute bottom-1.5 start-1.5 flex items-center gap-1">
          <ImageAttachmentPicker
            files={intake.files}
            onPick={intake.add}
            disabled={intake.disabled}
          />
        </div>
        <ImageAttachmentAnnouncer count={intake.files.length} />
      </div>
      {hintLine}
      <ImageAttachmentList
        files={intake.files}
        onChange={intake.setFiles}
        leading={leadingAttachments}
        error={problem}
      />
    </div>
  );
}
