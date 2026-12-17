import {
  type ClassifiedLinkTarget,
  classifyMarkdownHref,
  isExternalHref,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { posToDOMRect } from '@tiptap/core';
import { CircleAlert, File, FolderOpen, Globe, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useFileLinkAccess } from '@/cloud-web/use-file-link-access';
import {
  HeldTooltipLabel,
  heldControlProps,
  useWriteHoldNotice,
} from '@/components/BrainOpenStatus';
import { CopyButton } from '@/components/copy/CopyButton';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { InteractionPropPanel } from '../../components/InteractionPropPanel';
import { resolveLinkTargetIntent } from '../../components/link-target-intent';
import { usePageList } from '../../components/PageListContext';
import { Button } from '../../components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/base-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/base-tooltip';
import { Input } from '../../components/ui/input';
import { hrefOfRoute, routeHref } from '../../lib/app-route';
import { getBrainScopeGeneration } from '../../lib/brain-scope';
import {
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
  writeCreatedPageHash,
} from '../../lib/create-page';
import { hashFromDocPath } from '../../lib/doc-hash';
import { normalizeDocPathInput } from '../../lib/doc-paths';
import { pageLabelOf } from '../../lib/listed-entry';
import { cn } from '../../lib/utils';
import { editorOpensFileUrlLinks, opensFileUrlLink } from '../file-url-link-click';
import {
  buildCurrentRelativeMarkdownHref,
  type ChipLinkNavigation,
  chipLinkActivation,
  classifyCurrentMarkdownHref,
  sectionHashHref,
  toMarkdownTargetHashHref,
} from '../internal-link-helpers';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from '../link-path-suggestions';
import { CloudPagePreview } from '../link-preview/CloudPagePreview';
import { InternalDocPreviewCard } from '../link-preview/InternalDocPreviewCard.tsx';
import { useInternalDocPreview } from '../link-preview/use-internal-doc-preview.ts';
import { isSafeNavigationUrl } from '../safe-navigation-url';
import { linksToAnotherFile } from '../single-file-link-click';
import { consumePendingLinkEdit } from './link-edit-autoopen';
import { isResolvedAssetHref } from './link-resolution';
import { getCurrentMarkInfo } from './mark-interaction-bridge';
import { useHeadings } from './use-headings';
import { isResolvedWikiLinkTarget, resolveWikiLinkTargetPath } from './wiki-link-helpers';

export type MarkdownLinkEditMode = 'doc' | 'anchor' | 'external';

export function getMarkdownLinkEditMode(
  value: string,
  fallback: MarkdownLinkEditMode,
): MarkdownLinkEditMode {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('#')) return 'anchor';
  if (isExternalHref(trimmed)) return 'external';
  return 'doc';
}

function getInitialMarkdownLinkEditMode(target: ClassifiedLinkTarget | null): MarkdownLinkEditMode {
  if (target?.kind === 'doc') return 'doc';
  if (target?.kind === 'anchor') return 'anchor';
  return 'external';
}

interface EditMarkdownLinkDialogProps {
  open: boolean;
  href: string;
  text: string;
  pages: ReadonlySet<string>;
  folderPaths: ReadonlySet<string>;
  loading: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (href: string, text: string, labelChanged: boolean) => void;
}

function EditMarkdownLinkDialog({
  open,
  href,
  text,
  pages,
  folderPaths,
  loading,
  onOpenChange,
  onSave,
}: EditMarkdownLinkDialogProps) {
  const [editTarget, setEditTarget] = useState('');
  const [editAnchor, setEditAnchor] = useState('');
  const [editLabel, setEditLabel] = useState('');
  const [editMode, setEditMode] = useState<MarkdownLinkEditMode>('doc');
  const targetId = useId();
  const anchorId = useId();
  const labelId = useId();
  const headingListId = useId();
  const { t } = useLingui();

  const prevOpenRef = useRef(false);
  const labelSnapshotRef = useRef('');

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      return;
    }
    if (prevOpenRef.current) return;
    prevOpenRef.current = true;
    labelSnapshotRef.current = text;
    setEditLabel(text);
    const classified = classifyCurrentMarkdownHref(href);
    setEditMode(getInitialMarkdownLinkEditMode(classified));
    if (classified?.kind === 'doc') {
      setEditTarget(resolveName(pages, classified.documentPath) ?? classified.documentPath);
      setEditAnchor(classified.anchor ?? '');
      return;
    }
    if (classified?.kind === 'anchor') {
      setEditTarget(`#${classified.anchor}`);
      setEditAnchor('');
      return;
    }
    setEditTarget(classified?.kind === 'external' ? classified.url : href);
    setEditAnchor('');
  }, [open, href, text, pages]);

  const docTarget = normalizeDocPathInput(editTarget);
  const targetPath = resolveWikiLinkTargetPath(docTarget, pages) ?? docTarget;
  const docTargetMode = editMode === 'doc';
  const resolvedDocTarget = docTargetMode && isResolvedWikiLinkTarget(docTarget, pages);
  const headings = useHeadings(targetPath, resolvedDocTarget && open);
  const showHeadings = !!headings?.length;

  function handleSave() {
    const trimmedTarget = editTarget.trim();
    if (!trimmedTarget) return;
    const nextHref = docTargetMode
      ? buildCurrentRelativeMarkdownHref(targetPath, editAnchor.trim() || null)
      : trimmedTarget;
    const labelChanged = editLabel.trim() !== labelSnapshotRef.current.trim();
    onSave(nextHref, editLabel, labelChanged);
    onOpenChange(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    }
  }

  function handlePathSuggestionSelect(suggestion: LinkPathSuggestion) {
    setEditTarget(suggestion.path);
    setEditMode('doc');
    setEditAnchor('');
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-ok-layer-spawned="">
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit markdown link</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Update the destination and optional section anchor.</Trans>
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-6 pb-2">
          <div>
            <label className="mb-1.5 inline-block text-sm font-medium" htmlFor={targetId}>
              {docTargetMode ? <Trans>Page</Trans> : <Trans>Link target</Trans>}
            </label>
            <LinkPathSuggestionInput
              id={targetId}
              value={editTarget}
              pages={pages}
              folderPaths={folderPaths}
              loading={loading}
              onValueChange={(nextValue) => {
                setEditTarget(nextValue);
                setEditMode((current) => getMarkdownLinkEditMode(nextValue, current));
              }}
              onSuggestionSelect={handlePathSuggestionSelect}
              placeholder={t`guides/install or https://example.com`}
              autoFocus
              onKeyDown={handleKeyDown}
            />
          </div>

          <div>
            <label className="mb-1.5 inline-block text-sm font-medium" htmlFor={labelId}>
              <Trans>
                Label <span className="font-normal text-muted-foreground">(visible link text)</span>
              </Trans>
            </label>
            <Input
              id={labelId}
              value={editLabel}
              onChange={(e) => setEditLabel(e.target.value)}
              placeholder={t`Display text`}
              onKeyDown={handleKeyDown}
            />
          </div>

          {docTargetMode ? (
            <div>
              <label className="mb-1.5 inline-block text-sm font-medium" htmlFor={anchorId}>
                <Trans>
                  Section{' '}
                  <span className="font-normal text-muted-foreground">
                    (optional heading anchor)
                  </span>
                </Trans>
              </label>
              <Input
                id={anchorId}
                value={editAnchor}
                onChange={(e) => setEditAnchor(e.target.value)}
                placeholder={t`heading-slug`}
                onKeyDown={handleKeyDown}
              />
              {showHeadings ? (
                <div
                  id={headingListId}
                  className="mt-1.5 max-h-36 overflow-y-auto subtle-scrollbar rounded-md border border-border bg-muted/30"
                >
                  {headings.map((heading) => (
                    <button
                      key={`${heading.slug}-${heading.level}-${heading.text}`}
                      type="button"
                      aria-pressed={editAnchor === heading.slug}
                      className={cn(
                        'flex w-full items-center gap-2 px-2 py-1 text-left text-sm hover:bg-accent hover:text-accent-foreground',
                        editAnchor === heading.slug && 'bg-accent text-accent-foreground',
                      )}
                      style={{ paddingLeft: `${(heading.level - 1) * 12 + 8}px` }}
                      onClick={() => setEditAnchor(editAnchor === heading.slug ? '' : heading.slug)}
                    >
                      <span className="w-7 shrink-0 font-mono text-[10px] text-muted-foreground">
                        H{heading.level}
                      </span>
                      <span className="truncate">{heading.text}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <DialogCancel>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <Button onClick={handleSave} disabled={!editTarget.trim()}>
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface InternalLinkPropPanelProps {
  editor: Editor;
  nodeId: string;
  sourceDocumentPath: string;
  onClose: () => void;
  onNavigate: ChipLinkNavigation;
}

export function InternalLinkPropPanel({
  editor,
  nodeId,
  sourceDocumentPath,
  onClose,
  onNavigate,
}: InternalLinkPropPanelProps) {
  const info = getCurrentMarkInfo(editor.state, nodeId);
  const href = (info?.attrs?.href as string | undefined) ?? '';
  const linkStyle = info?.attrs?.linkStyle;
  const canEditDestination =
    linkStyle !== 'full' && linkStyle !== 'collapsed' && linkStyle !== 'shortcut';

  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);

  useEffect(() => {
    if (consumePendingLinkEdit(nodeId)) setEditDialogOpen(true);
  }, [nodeId]);

  const {
    addPage,
    assetPaths,
    filePaths,
    folderPaths,
    pages,
    pagesBySlug,
    pagesByBasename,
    loading,
  } = usePageList();
  const { t } = useLingui();
  const singleFileHost = useLocalSingleFileHost();
  const browserNoteId = useId();

  const target = href ? classifyMarkdownHref(href, sourceDocumentPath) : null;
  const namesTrackedFile =
    target?.kind === 'doc' &&
    isResolvedAssetHref(href, sourceDocumentPath, assetPaths, filePaths, { literal: false });
  const docIntent =
    target?.kind === 'doc' && !namesTrackedFile
      ? resolveLinkTargetIntent(target.documentPath, {
          pages,
          folderPaths,
          pagesBySlug,
          pagesByBasename,
        })
      : null;
  const readOnly = !useDocumentAccess().canEdit;
  const hold = useWriteHoldNotice('edit');
  const fileLink = useFileLinkAccess(
    target?.kind === 'doc' && !namesTrackedFile ? { form: 'markdown', text: href } : null,
  );
  const docPreview = useInternalDocPreview({
    documentPath:
      target?.kind === 'doc' &&
      docIntent?.kind === 'navigate' &&
      docIntent.displayState === 'resolved'
        ? docIntent.hashPath
        : null,
    anchor: target?.kind === 'doc' ? target.anchor : null,
    enabled: true,
  });

  if (!info) {
    return null;
  }

  const linkText = editor.state.doc.textBetween(info.from, info.to);

  function handleSave(nextHref: string, nextText: string, labelChanged: boolean) {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    if (!live) return;
    const trimmedText = nextText.trim();
    if (!labelChanged || !trimmedText) {
      editor
        .chain()
        .setTextSelection({ from: live.from, to: live.to })
        .extendMarkRange('link')
        .updateAttributes('link', { href: nextHref })
        .run();
      return;
    }
    const linkType = editor.schema.marks.link;
    if (!linkType) return;
    const linkMark = linkType.create({ href: nextHref });
    const textNode = editor.schema.text(trimmedText, [linkMark]);
    editor.view.dispatch(editor.state.tr.replaceWith(live.from, live.to, textNode));
  }

  function handleRemove() {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    if (!live) return;
    editor
      .chain()
      .focus()
      .setTextSelection({ from: live.from, to: live.to })
      .extendMarkRange('link')
      .unsetLink()
      .run();
    onClose();
  }

  function handleEmptyHrefDialogOpenChange(open: boolean) {
    if (open) {
      setEditDialogOpen(true);
      return;
    }

    const live = getCurrentMarkInfo(editor.state, nodeId);
    const liveHref = (live?.attrs?.href as string | undefined) ?? '';
    if (liveHref) {
      setEditDialogOpen(false);
      return;
    }

    if (live) {
      editor.chain().focus().deleteRange({ from: live.from, to: live.to }).run();
    }
    onClose();
  }

  const editDialog = canEditDestination ? (
    <EditMarkdownLinkDialog
      open={editDialogOpen}
      href={href}
      text={linkText}
      pages={pages}
      folderPaths={folderPaths}
      loading={loading}
      onOpenChange={href ? setEditDialogOpen : handleEmptyHrefDialogOpenChange}
      onSave={handleSave}
    />
  ) : null;

  if (!href) {
    return <>{editDialog}</>;
  }

  const displayHref =
    target?.kind === 'doc'
      ? `${pageLabelOf(target.documentPath)}${target.anchor ? `#${target.anchor}` : ''}`
      : target?.kind === 'anchor'
        ? `#${target.anchor}`
        : target?.kind === 'external'
          ? target.url
          : href;

  function updateMissingLinkHref(path: string) {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    if (!live) return;
    editor
      .chain()
      .setTextSelection({ from: live.from, to: live.to })
      .extendMarkRange('link')
      .updateAttributes('link', {
        href: buildCurrentRelativeMarkdownHref(
          path,
          target?.kind === 'doc' ? (target.anchor ?? null) : null,
        ),
      })
      .run();
  }

  const isExternalLink =
    target?.kind === 'external' && (singleFileHost !== 'desktop' || target.url[1] !== ':');
  let stateLabel: { icon: React.ReactNode; text: string; className: string };
  let isUnresolved = false;
  let isFileBesideNote = false;
  let isFolder = false;
  let missingCreateSeed: CreatePageSeed | null = null;

  if (loading) {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (target?.kind === 'asset') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Asset reference`,
      className: 'text-muted-foreground',
    };
  } else if (isExternalLink) {
    stateLabel = {
      icon: <Globe className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`External link`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'anchor') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Anchor in this page`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'checking') {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'no-access') {
    stateLabel = {
      icon: <Lock className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`You don't have access to this page.`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'could-not-check') {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Couldn't check this link.`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'open') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Page link`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc') {
    isFolder = docIntent?.kind === 'navigate' && docIntent.displayState === 'folder';
    isUnresolved = docIntent?.kind === 'create' && singleFileHost === null;
    isFileBesideNote = docIntent?.kind === 'create' && singleFileHost !== null;
    missingCreateSeed =
      docIntent?.kind === 'create'
        ? { initialDir: docIntent.initialDir, suggestedName: docIntent.suggestedName }
        : null;
    if (isFolder) {
      stateLabel = {
        icon: <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />,
        text: t`Folder`,
        className: 'text-muted-foreground',
      };
    } else if (isUnresolved) {
      stateLabel = {
        icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
        text: t`Page not found`,
        className: 'text-destructive',
      };
    } else {
      stateLabel = {
        icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
        text: t`Page link`,
        className: 'text-muted-foreground',
      };
    }
  } else if (
    singleFileHost !== null &&
    linksToAnotherFile({ text: href, kind: 'markdown' }, sourceDocumentPath)
  ) {
    isFileBesideNote = true;
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Page link`,
      className: 'text-muted-foreground',
    };
  } else {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Unrecognized link`,
      className: 'text-muted-foreground/80',
    };
  }

  const linkHref =
    target?.kind === 'doc' && fileLink?.kind === 'open'
      ? routeHref(
          hashFromDocPath(
            fileLink.path,
            target.anchor === null ? null : decodeHrefAnchor(target.anchor),
          ),
        )
      : target?.kind === 'doc'
        ? hrefOfRoute(
            toMarkdownTargetHashHref({
              documentPath:
                docIntent?.kind === 'navigate' ? docIntent.hashPath : target.documentPath,
              anchor: target.anchor,
            }),
          )
        : target?.kind === 'anchor'
          ? hrefOfRoute(sectionHashHref(target.anchor, sourceDocumentPath))
          : target?.kind === 'external' &&
              (isSafeNavigationUrl(target.url) ||
                (editorOpensFileUrlLinks(editor) && opensFileUrlLink(target.url)))
            ? target.url
            : null;
  const opensFileBesideNote =
    singleFileHost === 'desktop' && (isFileBesideNote || target?.kind === 'asset');
  const chipHref = linkHref ?? (opensFileBesideNote ? href : null);
  const navigable =
    !loading &&
    chipHref !== null &&
    (opensFileBesideNote ||
      target?.kind === 'anchor' ||
      target?.kind === 'external' ||
      (target?.kind === 'doc' &&
        !isUnresolved &&
        !isFileBesideNote &&
        !isFolder &&
        fileLink?.kind !== 'checking' &&
        fileLink?.kind !== 'no-access' &&
        fileLink?.kind !== 'could-not-check'));

  const triggerReference = {
    getBoundingClientRect: () => {
      const live = getCurrentMarkInfo(editor.state, nodeId);
      if (!live) return new DOMRect();
      try {
        return posToDOMRect(editor.view, live.from, live.to);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  async function handleCreatePage() {
    if (!missingCreateSeed || isCreating) return;
    setIsCreating(true);
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    try {
      await createPageFromSeedAndUpdate(missingCreateSeed, {
        addPage,
        onCreated(path) {
          updateMissingLinkHref(path);
          writeCreatedPageHash(path, createStartedInScopeGeneration);
          onClose();
        },
      });
      setIsCreating(false);
    } catch (err) {
      showCreatePageFailure(err);
      setIsCreating(false);
    }
  }

  const iconNode = (
    <span className={cn('flex shrink-0', stateLabel.className)}>{stateLabel.icon}</span>
  );
  const showsBrowserNote =
    !loading && singleFileHost === 'browser' && (isFileBesideNote || target?.kind === 'asset');
  const iconElement =
    isUnresolved || isFileBesideNote ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="flex shrink-0" data-slot="internal-link-prop-panel-icon-trigger" />
          }
        >
          {iconNode}
        </TooltipTrigger>
        <TooltipContent>{stateLabel.text}</TooltipContent>
      </Tooltip>
    ) : (
      iconNode
    );

  return (
    <>
      {editDialog}

      <InteractionPropPanel
        kind="internal-link"
        ariaLabel={`${stateLabel.text}: ${displayHref}`}
        ariaDescribedBy={showsBrowserNote ? browserNoteId : undefined}
        onDeactivate={onClose}
        triggerReference={triggerReference}
        className="w-96"
      >
        <div className="flex items-center gap-2">
          {iconElement}
          <div className="min-w-0 flex-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  navigable ? (
                    <a
                      href={chipHref ?? undefined}
                      {...(isExternalLink ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                      {...chipLinkActivation(onNavigate, onClose, chipHref)}
                      data-slot="internal-link-prop-panel-text"
                      className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                    >
                      {displayHref}
                    </a>
                  ) : (
                    <span
                      data-slot="internal-link-prop-panel-text"
                      className={cn(
                        'block truncate text-sm font-medium',
                        isUnresolved ? 'text-muted-foreground' : 'text-foreground',
                      )}
                    >
                      {displayHref}
                    </span>
                  )
                }
              />
              <TooltipContent className="max-w-80 break-all">{displayHref}</TooltipContent>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {isUnresolved && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="link"
                {...heldControlProps(hold)}
                disabled={isCreating}
                onClick={() => {
                  if (hold === null) void handleCreatePage();
                }}
                data-slot="internal-link-prop-panel-create"
                className="flex items-center text-foreground aria-disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {isCreating ? <Trans>Creating...</Trans> : <Trans>Create page</Trans>}
              </Button>
            ) : null}
            {canEditDestination && !readOnly ? (
              <Tooltip disableHoverablePopup>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t`Edit`}
                      {...heldControlProps(hold)}
                      onClick={() => {
                        if (hold === null) setEditDialogOpen(true);
                      }}
                      data-slot="internal-link-prop-panel-edit"
                      className="aria-disabled:opacity-50"
                    />
                  }
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  <HeldTooltipLabel hold={hold}>
                    <Trans>Edit</Trans>
                  </HeldTooltipLabel>
                </TooltipContent>
              </Tooltip>
            ) : null}
            <CopyButton text={href} label={t`Copy link`} size="icon-sm" />
            {readOnly ? null : (
              <Tooltip disableHoverablePopup>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t`Remove`}
                      {...heldControlProps(hold)}
                      onClick={() => {
                        if (hold === null) handleRemove();
                      }}
                      data-slot="internal-link-prop-panel-remove"
                      className="aria-disabled:opacity-50"
                    />
                  }
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  <HeldTooltipLabel hold={hold}>
                    <Trans>Remove</Trans>
                  </HeldTooltipLabel>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {target?.kind === 'doc' && fileLink?.kind === 'no-access' ? (
          <p className="mt-1 text-sm text-muted-foreground">{stateLabel.text}</p>
        ) : null}
        {target?.kind === 'doc' && fileLink?.kind === 'could-not-check' ? (
          <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
            <p>{stateLabel.text}</p>
            <Button type="button" variant="outline" size="sm" onClick={fileLink.retry}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : null}
        {showsBrowserNote ? (
          <p id={browserNoteId} className="mt-1 text-sm text-muted-foreground">
            <Trans>This link won't open in the browser.</Trans>
          </p>
        ) : null}
        {hold !== null && !readOnly ? (
          <p id={hold.reasonId} className="mt-1 text-sm text-muted-foreground">
            {hold.reason}
          </p>
        ) : null}
        {target?.kind === 'external' ? <CloudPagePreview key={nodeId} href={target.url} /> : null}
        {docPreview ? <InternalDocPreviewCard preview={docPreview} /> : null}
      </InteractionPropPanel>
    </>
  );
}
