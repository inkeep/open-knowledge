import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  getWikiLinkText,
  normalizeNullableString,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { resolveWikiLinkTarget } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { posToDOMRect } from '@tiptap/core';
import {
  CircleAlert,
  File,
  FileImage,
  FolderOpen,
  Globe,
  Lock,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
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
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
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
import { getBrainScopeGeneration } from '../../lib/brain-scope';
import {
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
  writeCreatedPageHash,
} from '../../lib/create-page';
import { hashFromAssetPath, hashFromDocPath } from '../../lib/doc-hash';
import { cn } from '../../lib/utils';
import {
  type ChipLinkNavigation,
  chipLinkActivation,
  toInternalHashHref,
} from '../internal-link-helpers';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from '../link-path-suggestions';
import { CloudPagePreview } from '../link-preview/CloudPagePreview';
import { InternalDocPreviewCard } from '../link-preview/InternalDocPreviewCard.tsx';
import { useInternalDocPreview } from '../link-preview/use-internal-doc-preview.ts';
import { isSafeNavigationUrl } from '../safe-navigation-url';
import { isInMissingLinkBubbleMenu, showCreatePageControl } from './missing-wiki-link-bubble-menu';
import { useHeadings } from './use-headings';
import {
  getWikiLinkResolutionCandidates,
  isResolvedWikiLinkTarget,
  resolveWikiLinkAssetTarget,
} from './wiki-link-helpers';

interface EditWikiLinkDialogProps {
  open: boolean;
  target: string;
  alias: string | null;
  anchor: string | null;
  pages: ReadonlySet<string>;
  assetPaths: ReadonlySet<string>;
  filePaths: ReadonlySet<string>;
  loading: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (target: string, alias: string | null, anchor: string | null) => void;
}

function EditWikiLinkDialog({
  open,
  target,
  alias,
  anchor,
  pages,
  assetPaths,
  filePaths,
  loading,
  onOpenChange,
  onSave,
}: EditWikiLinkDialogProps) {
  const [editTarget, setEditTarget] = useState(target);
  const [editAlias, setEditAlias] = useState(alias ?? '');
  const [editAnchor, setEditAnchor] = useState(anchor ?? '');
  const targetId = useId();
  const anchorId = useId();
  const aliasId = useId();
  const headingListId = useId();
  const { t } = useLingui();

  const editAssetPath = resolveWikiLinkAssetTarget(editTarget, assetPaths, filePaths);
  const isEditTargetResolved = isResolvedWikiLinkTarget(editTarget, pages, assetPaths, filePaths);
  const headings = useHeadings(
    editTarget,
    isEditTargetResolved && !editAssetPath && open,
    listWikiLinkTargetHeadings,
  );

  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      return;
    }
    if (prevOpenRef.current) return;
    prevOpenRef.current = true;
    setEditTarget(target);
    setEditAlias(alias ?? '');
    setEditAnchor(anchor ?? '');
  }, [open, target, alias, anchor]);

  function handleSave() {
    const trimmed = editTarget.trim();
    if (!trimmed) return;
    onSave(trimmed, editAlias.trim() || null, editAnchor.trim() || null);
    onOpenChange(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    }
  }

  function handlePathSuggestionSelect(suggestion: LinkPathSuggestion) {
    setEditTarget(suggestion.kind === 'page' ? wikiLinkStem(suggestion.path) : suggestion.path);
    setEditAnchor('');
  }

  const counts = new Map<string, number>();
  const headingsWithKeys = headings?.map((h) => {
    const count = counts.get(h.slug) ?? 0;
    counts.set(h.slug, count + 1);
    const reactKey = count === 0 ? h.slug : `${h.slug}-${count}`;
    return { ...h, reactKey };
  });
  const showHeadings = !!headingsWithKeys?.length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-ok-layer-spawned="">
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit wiki link</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Modify the link target, anchor, and display label.</Trans>
          </DialogDescription>
        </DialogHeader>

        <DialogBody>
          <div className="space-y-6">
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor={targetId}>
                <Trans>
                  Page <span className="text-destructive">*</span>
                </Trans>
              </label>
              <LinkPathSuggestionInput
                id={targetId}
                value={editTarget}
                pages={pages}
                assetPaths={assetPaths}
                includeAssets
                loading={loading}
                onValueChange={setEditTarget}
                onSuggestionSelect={handlePathSuggestionSelect}
                placeholder={t`page-name`}
                autoFocus
                aria-required="true"
                onKeyDown={handleKeyDown}
              />
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor={aliasId}>
                <Trans>
                  Label{' '}
                  <span className="font-normal text-muted-foreground">(optional display text)</span>
                </Trans>
              </label>
              <Input
                id={aliasId}
                value={editAlias}
                onChange={(e) => setEditAlias(e.target.value)}
                placeholder={t`Custom display text`}
                onKeyDown={handleKeyDown}
              />
            </div>

            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor={anchorId}>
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
              {showHeadings && (
                <div
                  id={headingListId}
                  className="mt-1.5 max-h-36 overflow-y-auto subtle-scrollbar rounded-md border border-border bg-muted/30"
                >
                  {headingsWithKeys.map((h) => (
                    <button
                      key={h.reactKey}
                      type="button"
                      aria-pressed={editAnchor === h.slug}
                      className={cn(
                        'flex w-full items-center gap-2 px-2 py-1 text-left text-sm hover:bg-accent hover:text-accent-foreground',
                        editAnchor === h.slug && 'bg-accent text-accent-foreground',
                      )}
                      style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                      onClick={() => setEditAnchor(editAnchor === h.slug ? '' : h.slug)}
                    >
                      <span className="w-7 shrink-0 font-mono text-[10px] text-muted-foreground">
                        H{h.level}
                      </span>
                      <span className="truncate">{h.text}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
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

interface WikiLinkPropPanelProps {
  editor: Editor;
  nodeId: string;
  getPos: () => number | undefined;
  onClose: () => void;
  onNavigate: ChipLinkNavigation;
}

export function WikiLinkPropPanel({
  editor,
  nodeId,
  getPos,
  onClose,
  onNavigate,
}: WikiLinkPropPanelProps) {
  const pos = getPos();
  const node = pos != null ? editor.state.doc.nodeAt(pos) : null;
  const target = String(node?.attrs.target ?? '');
  const alias = normalizeNullableString(node?.attrs.alias);
  const anchor = normalizeNullableString(node?.attrs.anchor);
  const label = getWikiLinkText({ target, alias, anchor });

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
  const singleFileHost = useLocalSingleFileHost();
  const browserNoteId = useId();
  const classifiedTarget = resolveWikiLinkTarget(target, anchor, {
    pages,
    pagesBySlug,
    pagesByBasename,
    assetPaths,
    filePaths,
  });
  const externalTarget = classifiedTarget?.kind === 'external' ? classifiedTarget : null;
  const assetPath =
    classifiedTarget?.kind === 'asset'
      ? (resolveWikiLinkAssetTarget(classifiedTarget.url, assetPaths, filePaths) ??
        classifiedTarget.url.replace(/^\//, ''))
      : null;
  const linkIntent = assetPath
    ? null
    : resolveLinkTargetIntent(target, {
        pages,
        folderPaths,
        pagesBySlug,
        pagesByBasename,
        fallbackTargets: getWikiLinkResolutionCandidates(target),
      });

  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const { t } = useLingui();
  const readOnly = !useDocumentAccess().canEdit;
  const hold = useWriteHoldNotice('edit');
  const fileLink = useFileLinkAccess(
    externalTarget || assetPath || !target ? null : { form: 'wiki', text: target },
  );

  const resolvedDocPreview = useInternalDocPreview({
    documentPath:
      !externalTarget &&
      !loading &&
      linkIntent?.kind === 'navigate' &&
      linkIntent.displayState === 'resolved'
        ? linkIntent.hashPath
        : null,
    anchor,
    enabled: true,
  });

  if (!node) {
    return null;
  }

  function handleSaveEdit(newTarget: string, newAlias: string | null, newAnchor: string | null) {
    const livePos = getPos();
    if (livePos == null) return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(livePos, undefined, {
        ...editor.state.doc.nodeAt(livePos)?.attrs,
        target: newTarget,
        alias: newAlias,
        anchor: newAnchor,
      }),
    );
  }

  function handleRemove() {
    const livePos = getPos();
    if (livePos == null) return;
    const nodeAtPos = editor.state.doc.nodeAt(livePos);
    if (!nodeAtPos) return;
    editor.view.dispatch(editor.state.tr.delete(livePos, livePos + nodeAtPos.nodeSize));
    onClose();
  }

  function updateMissingLinkTarget(linkText: string) {
    if (linkText !== target) {
      const livePos = getPos();
      if (livePos == null) return;
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(livePos, undefined, {
          ...editor.state.doc.nodeAt(livePos)?.attrs,
          target: linkText,
          alias: alias ?? label,
        }),
      );
    }
  }

  function missingCreateSeed(): CreatePageSeed | null {
    if (linkIntent?.kind !== 'create') return null;
    return {
      initialDir: linkIntent.initialDir,
      suggestedName: linkIntent.suggestedName,
    };
  }

  async function handleCreatePage() {
    const seed = missingCreateSeed();
    if (!seed || isCreating) return;
    setIsCreating(true);
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    try {
      await createPageFromSeedAndUpdate(seed, {
        addPage,
        onCreated(path) {
          updateMissingLinkTarget(wikiLinkStem(path));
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

  const isAsset = !externalTarget && !loading && assetPath !== null;
  const isResolved =
    fileLink?.kind === 'open' ||
    (fileLink === null &&
      !externalTarget &&
      !loading &&
      linkIntent?.kind === 'navigate' &&
      linkIntent.displayState === 'resolved');
  const isFolder =
    fileLink === null &&
    !externalTarget &&
    !loading &&
    linkIntent?.kind === 'navigate' &&
    linkIntent.displayState === 'folder';
  const isMissing =
    fileLink === null && !externalTarget && !loading && !assetPath && linkIntent?.kind === 'create';
  const isUnresolved = isMissing && singleFileHost === null;
  const isFileBesideNote = isMissing && singleFileHost !== null;

  const isExternalLink = !!externalTarget;
  const linkHref = externalTarget
    ? isSafeNavigationUrl(externalTarget.url)
      ? externalTarget.url
      : null
    : isAsset && assetPath
      ? hashFromAssetPath(assetPath)
      : fileLink?.kind === 'open'
        ? hashFromDocPath(fileLink.path, anchor)
        : isResolved && linkIntent?.kind === 'navigate'
          ? toInternalHashHref({ documentPath: linkIntent.hashPath, anchor })
          : isFileBesideNote
            ? toInternalHashHref({ documentPath: target, anchor })
            : null;
  const opensAsset = isAsset && singleFileHost !== 'browser';
  const opensFileBesideNote = isFileBesideNote && singleFileHost === 'desktop';
  const chipHref = linkHref ?? (opensFileBesideNote ? target : null);
  const navigable =
    !loading &&
    chipHref !== null &&
    (isExternalLink || opensAsset || opensFileBesideNote || isResolved);
  const showsBrowserNote = singleFileHost === 'browser' && (isFileBesideNote || isAsset);

  let stateLabel: { icon: React.ReactNode; text: string; className: string };
  if (loading || fileLink?.kind === 'checking') {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (fileLink?.kind === 'no-access') {
    stateLabel = {
      icon: <Lock className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`You don't have access to this page.`,
      className: 'text-muted-foreground',
    };
  } else if (fileLink?.kind === 'could-not-check') {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Couldn't check this link.`,
      className: 'text-muted-foreground',
    };
  } else if (externalTarget) {
    stateLabel = {
      icon: <Globe className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`External wiki link`,
      className: 'text-muted-foreground',
    };
  } else if (isAsset) {
    stateLabel = {
      icon: <FileImage className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Asset`,
      className: 'text-muted-foreground',
    };
  } else if (isFolder) {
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
  } else if (isResolved || isFileBesideNote) {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Wiki link`,
      className: 'text-muted-foreground',
    };
  } else {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Unrecognized wiki link`,
      className: 'text-muted-foreground/80',
    };
  }

  const triggerReference = {
    getBoundingClientRect: () => {
      const livePos = getPos();
      if (typeof livePos !== 'number') return new DOMRect();
      const liveNode = editor.state.doc.nodeAt(livePos);
      if (!liveNode) return new DOMRect();
      try {
        return posToDOMRect(editor.view, livePos, livePos + liveNode.nodeSize);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  const displayText =
    assetPath ?? (externalTarget ? externalTarget.url : `${target}${anchor ? `#${anchor}` : ''}`);
  const copyContent = (() => {
    const inner = anchor ? `${target}#${anchor}` : target;
    return alias ? `[[${inner}|${alias}]]` : `[[${inner}]]`;
  })();

  const iconNode = (
    <span className={cn('flex shrink-0', stateLabel.className)}>{stateLabel.icon}</span>
  );
  const iconElement =
    isUnresolved || isFileBesideNote ? (
      <Tooltip>
        <TooltipTrigger
          render={<span className="flex shrink-0" data-slot="wiki-link-prop-panel-icon-trigger" />}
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
      <InteractionPropPanel
        kind="wiki-link"
        belongsToPanel={(element) => isInMissingLinkBubbleMenu(editor, nodeId, element)}
        ariaLabel={`${stateLabel.text}: ${displayText}`}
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
                      {...chipLinkActivation(onNavigate, onClose)}
                      data-slot="wiki-link-prop-panel-text"
                      className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                    >
                      {displayText}
                    </a>
                  ) : (
                    <span
                      data-slot="wiki-link-prop-panel-text"
                      className={cn(
                        'block truncate text-sm font-medium',
                        isUnresolved ? 'text-muted-foreground' : 'text-foreground',
                      )}
                    >
                      {displayText}
                    </span>
                  )
                }
              />
              <TooltipContent className="max-w-80 break-all">{displayText}</TooltipContent>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {isUnresolved && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="link"
                ref={(element) =>
                  element ? showCreatePageControl(editor, { nodeId, element, getPos }) : undefined
                }
                {...heldControlProps(hold)}
                disabled={isCreating}
                onClick={() => {
                  if (hold === null) void handleCreatePage();
                }}
                data-slot="wiki-link-prop-panel-create"
                className="flex items-center text-foreground aria-disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {isCreating ? <Trans>Creating...</Trans> : <Trans>Create page</Trans>}
              </Button>
            ) : null}
            {readOnly ? null : (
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
                      data-slot="wiki-link-prop-panel-edit"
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
            )}
            <CopyButton text={copyContent} label={t`Copy link`} size="icon-sm" />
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
                      data-slot="wiki-link-prop-panel-remove"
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

        {fileLink?.kind === 'no-access' ? (
          <p className="mt-1 text-sm text-muted-foreground">{stateLabel.text}</p>
        ) : null}
        {fileLink?.kind === 'could-not-check' ? (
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
        {externalTarget ? <CloudPagePreview key={nodeId} href={externalTarget.url} /> : null}
        {resolvedDocPreview ? <InternalDocPreviewCard preview={resolvedDocPreview} /> : null}
      </InteractionPropPanel>

      <EditWikiLinkDialog
        open={editDialogOpen}
        target={target}
        alias={alias}
        anchor={anchor}
        pages={pages}
        assetPaths={assetPaths}
        filePaths={filePaths}
        loading={loading}
        onOpenChange={setEditDialogOpen}
        onSave={handleSaveEdit}
      />
    </>
  );
}
