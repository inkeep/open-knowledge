/**
 * Mirrors the JsxComponentView chrome pattern (precedent #no-hidden-content) so codeblocks compose visually with
 * other rich blocks.
 */

import { Trans, useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import { NodeViewContent, NodeViewWrapper } from '@tiptap/react';
import {
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  MessageSquare,
  Pencil,
  Settings2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useTheme } from 'next-themes';
import { useEffect, useId, useRef, useState } from 'react';
import { emitStartComment } from '@/comments/thread-bus';
import { canStartCommentAgents } from '@/comments/use-mentionable-agents';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { useCopyAction } from '@/components/copy/use-copy';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { localPageServer, useShownBrain } from '@/lib/brain-scope';
import { subscribeColorThemeEpoch } from '@/lib/color-theme-epoch';
import { cn } from '@/lib/utils';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { InlineTextEdit } from '../components/InlineTextEdit.tsx';
import {
  LazyCodePreviewEditModal,
  preloadCodePreviewEditModal,
} from '../components/lazy-code-mirror-surfaces';
import { PreviewBlockedNotice } from '../components/PreviewBlockedNotice';
import { ResizeHandles } from '../components/ResizeHandles.tsx';
import { useEditorTakesEdits } from '../document-access';
import { CODE_BLOCK_LANGUAGES, normalizeCodeLanguage } from './code-block-languages';
import {
  addMetaToken,
  getMetaTitle,
  metaHasToken,
  PREVIEWABLE_LANGUAGES,
  parsePreviewHeight,
  parsePreviewWidth,
  removeMetaToken,
  setMetaKeyValue,
  setMetaTitle,
  shouldShowPreview,
} from './code-block-meta';
import { getEditorPath } from './doc-context';
import { PreviewFrame } from './PreviewFrame';
import { usePreviewLinks } from './PreviewLinkBar';
import { previewBrainMedia } from './preview-brain-media';
import {
  buildPreviewIframeHeader,
  buildPreviewThemeMessage,
  type PreviewBlockedRequest,
  type PreviewTheme,
  parsePreviewCspViolationMessage,
  parsePreviewHeightMessage,
} from './preview-iframe-header';

const PLAIN_TEXT = 'plaintext';

function EditPreview(props: { header: string; content: string; authoredContent: string }) {
  const { t } = useLingui();
  const { frameRef, reset, bar } = usePreviewLinks();
  return (
    <div className="flex size-full flex-col">
      <div className="min-h-24 flex-1">
        <PreviewFrame
          title={t`HTML preview`}
          className="size-full border-0"
          {...props}
          frameRef={frameRef}
          onFrameReset={reset}
        />
      </div>
      {bar}
    </div>
  );
}

function readAppTheme(): PreviewTheme {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
    ? 'dark'
    : 'light';
}

function useCursorInside(editor: NodeViewProps['editor'], getPos: NodeViewProps['getPos']) {
  const [inside, setInside] = useState(false);
  useEffect(() => {
    const compute = () => {
      const pos = typeof getPos === 'function' ? getPos() : undefined;
      if (typeof pos !== 'number') return;
      const node = editor.state.doc.nodeAt(pos);
      if (!node) return;
      const { from, to } = editor.state.selection;
      const start = pos;
      const end = pos + node.nodeSize;
      const next = from < end && to > start;
      setInside((prev) => (prev === next ? prev : next));
    };
    compute();
    editor.on('selectionUpdate', compute);
    return () => {
      if (!editor.isDestroyed) editor.off('selectionUpdate', compute);
    };
  }, [editor, getPos]);
  return inside;
}

export function CodeBlockView({ node, updateAttributes, editor, getPos, selected }: NodeViewProps) {
  const { t } = useLingui();
  const commentReachesAgents = canStartCommentAgents();
  const CommentIcon = commentReachesAgents ? Sparkles : MessageSquare;
  const [open, setOpen] = useState(false);
  const previewWrapperRef = useRef<HTMLDivElement | null>(null);
  const { frameRef: previewFrameRef, reset, bar } = usePreviewLinks();
  const [autoHeight, setAutoHeight] = useState<number | null>(null);
  const [blockedRequests, setBlockedRequests] = useState<{
    blocked: PreviewBlockedRequest[];
    truncated: boolean;
  } | null>(null);
  const { resolvedTheme } = useTheme();
  const appTheme: PreviewTheme =
    resolvedTheme === 'dark' || resolvedTheme === 'light' ? resolvedTheme : readAppTheme();
  const [bakedTheme] = useState<PreviewTheme>(readAppTheme);
  const brain = useShownBrain();
  function previewProps(html: string) {
    const origin = brain?.kind === 'lone-file' ? undefined : localPageServer(brain)?.origin;
    const { content, localMediaOrigin } = previewBrainMedia(
      html,
      getEditorPath(editor) ?? '',
      origin,
    );
    return {
      header: buildPreviewIframeHeader(bakedTheme, undefined, localMediaOrigin),
      content,
      authoredContent: html,
    };
  }
  const rawLanguage = (node.attrs.language as string | null) ?? null;
  const rawMeta = (node.attrs.meta as string | null) ?? null;
  const updateFenceInfo = (info: { language?: string | null; meta?: string | null }) => {
    updateAttributes(
      node.attrs.sourceStyle === 'indented' ? { ...info, sourceStyle: 'fenced' } : info,
    );
  };
  const title = getMetaTitle(rawMeta);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const isEmbedded = useIsEmbedded();

  const selectionIsInsideThisBlock = (): boolean => {
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    if (typeof pos !== 'number') return false;
    const { from, to } = editor.state.selection;
    if (from === to) return false;
    return from > pos && to <= pos + node.nodeSize - 1;
  };
  const [hovered, setHovered] = useState(false);
  const baseId = useId();
  const titleInputId = `${baseId}-title-input`;
  const titleHelpId = `${baseId}-title-help`;
  const codeId = `${baseId}-code`;
  const rawMetaRef = useRef(rawMeta);
  useEffect(() => {
    rawMetaRef.current = rawMeta;
  }, [rawMeta]);
  const normalized = normalizeCodeLanguage(rawLanguage);
  const displayLabel = (lang: (typeof CODE_BLOCK_LANGUAGES)[number]) =>
    lang.labelMessage ? t(lang.labelMessage) : lang.label;
  const currentEntry = CODE_BLOCK_LANGUAGES.find((l) => l.value === normalized);
  const currentLabel = !rawLanguage
    ? t`Plain`
    : (currentEntry && displayLabel(currentEntry)) || rawLanguage;
  const previewToggled = metaHasToken(rawMeta, 'preview');
  const previewRenderable = normalized ? PREVIEWABLE_LANGUAGES.has(normalized) : false;
  const previewActive = shouldShowPreview(normalized, rawMeta);
  const previewHeight = previewActive ? parsePreviewHeight(rawMeta) : null;
  const previewWidth = previewActive ? parsePreviewWidth(rawMeta) : null;
  const effectivePreviewHeight =
    previewHeight ?? (autoHeight !== null ? `${autoHeight}px` : undefined);
  const codeVisible = !previewActive;
  const copyCode = useCopyAction(node.textContent, {
    valueId: codeVisible ? codeId : undefined,
  });

  const editable = useEditorTakesEdits(editor);
  const cursorInside = useCursorInside(editor, getPos);

  useEffect(() => {
    if (!previewActive) return;
    const postTheme = () => {
      previewFrameRef.current?.contentWindow?.postMessage(buildPreviewThemeMessage(appTheme), '*');
    };
    postTheme();
    return subscribeColorThemeEpoch(postTheme);
  }, [appTheme, previewActive, previewFrameRef]);

  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (!e.source || e.source !== previewFrameRef.current?.contentWindow) return;
      const reported = parsePreviewHeightMessage(e.data);
      if (reported !== null) {
        setAutoHeight((prev) =>
          prev !== null && Math.abs(prev - reported) <= 2 ? prev : reported,
        );
        return;
      }
      const violation = parsePreviewCspViolationMessage(e.data);
      if (violation !== null) setBlockedRequests(violation);
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [previewFrameRef]);

  const handleDelete = () => {
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    if (typeof pos !== 'number') return;
    try {
      editor.chain().focus().setNodeSelection(pos).deleteSelection().run();
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      console.warn('[CodeBlockView] delete failed — position race', err);
    }
  };

  const handleTogglePreview = () => {
    const next = previewToggled
      ? removeMetaToken(rawMeta, 'preview')
      : addMetaToken(rawMeta, 'preview');
    updateFenceInfo({ meta: next });
  };

  const handleTitleChange = (raw: string) => {
    const newMeta = setMetaTitle(rawMeta, raw.length > 0 ? raw : null);
    if (newMeta === rawMeta) return;
    updateFenceInfo({ meta: newMeta });
  };

  const handleEditSave = (value: string) => {
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    if (typeof pos !== 'number') return;
    try {
      const { schema, tr } = editor.state;
      const newNode = node.type.create(node.attrs, value.length > 0 ? schema.text(value) : null);
      tr.replaceWith(pos, pos + node.nodeSize, newNode);
      editor.view.dispatch(tr);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      console.warn('[CodeBlockView] edit-save failed — position race', err);
    }
  };

  const handleResizeEnd = (size: { width: number; height: number }) => {
    const w = `${Math.round(size.width)}px`;
    const h = `${Math.round(size.height)}px`;
    const withHeight = setMetaKeyValue(rawMetaRef.current, 'h', h);
    const next = setMetaKeyValue(withHeight, 'w', w);
    updateFenceInfo({ meta: next });
  };

  return (
    <NodeViewWrapper
      className="ok-codeblock relative my-3"
      data-language={rawLanguage ?? undefined}
      data-cursor-inside={cursorInside ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      data-preview={previewActive ? 'true' : undefined}
      data-code-visible={codeVisible ? 'true' : 'false'}
      data-hovered={hovered ? 'true' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {previewActive ? (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- stopPropagation required so resize-handle drags don't bubble into PM
        <div
          ref={previewWrapperRef}
          data-preview-host=""
          className={cn(
            'ok-codeblock-preview',
            codeVisible ? 'ok-codeblock-preview--with-code' : 'ok-codeblock-preview--solo',
          )}
          contentEditable={false}
          style={{
            ...(effectivePreviewHeight ? { height: effectivePreviewHeight } : {}),
            ...(previewWidth ? { width: previewWidth } : {}),
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <PreviewFrame
            title={t`HTML preview`}
            frameRef={previewFrameRef}
            {...previewProps(node.textContent)}
            className="ok-codeblock-preview-frame"
            onFrameReset={reset}
            onLoad={() => {
              setBlockedRequests(null);
              previewFrameRef.current?.contentWindow?.postMessage(
                buildPreviewThemeMessage(appTheme),
                '*',
              );
            }}
          />
          {editable ? (
            <ResizeHandles
              targetRef={previewWrapperRef}
              bounds={{
                minWidth: 192,
                maxWidth: Math.round(window.innerWidth * 0.9),
                minHeight: 128,
                maxHeight: Math.round(window.innerHeight * 0.9),
              }}
              onResize={(size) => {
                const el = previewWrapperRef.current;
                if (!el) return;
                el.style.width = `${size.width}px`;
                el.style.height = `${size.height}px`;
              }}
              onResizeEnd={handleResizeEnd}
            />
          ) : null}
        </div>
      ) : null}

      {previewActive ? bar : null}

      {previewActive && blockedRequests ? (
        <PreviewBlockedNotice
          blocked={blockedRequests.blocked}
          truncated={blockedRequests.truncated}
          onDismiss={() => setBlockedRequests(null)}
        />
      ) : null}

      {title ? (
        <div
          className="ok-codeblock-title"
          contentEditable={false}
          data-testid="ok-codeblock-title"
          title={title}
        >
          {editable ? (
            <InlineTextEdit
              editor={editor}
              value={title}
              ariaLabel={t`Title`}
              className="ok-codeblock-title-text"
              onCommit={handleTitleChange}
            />
          ) : (
            <span className="ok-codeblock-title-text">{title}</span>
          )}
        </div>
      ) : null}

      <pre
        className={cn(
          'ok-codeblock-pre m-0 overflow-x-auto px-5 py-4 font-mono text-sm leading-relaxed',
          previewActive && codeVisible ? 'rounded-b-lg' : null,
          !previewActive ? 'rounded-lg' : null,
        )}
        aria-hidden={!codeVisible || undefined}
      >
        <NodeViewContent<'code'>
          as="code"
          id={codeId}
          className={cn(
            'hljs block whitespace-pre bg-transparent p-0',
            rawLanguage ? `language-${rawLanguage}` : undefined,
          )}
        />
      </pre>

      <div className="mt-1 empty:hidden" contentEditable={false}>
        <CopyFailureLine action={copyCode} />
      </div>

      <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- stopPropagation required inside PM NodeView
        className="ok-codeblock-chrome"
        data-copy-feedback={copyCode.state.phase === 'idle' ? undefined : copyCode.state.phase}
        contentEditable={false}
        onMouseDown={(e) => e.stopPropagation()}
        {...{ [OPT_OUT_ATTR]: 'true' }}
      >
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            disabled={!editable}
            render={
              <button
                type="button"
                className="ok-codeblock-chrome-btn ok-codeblock-chrome-lang"
                aria-label={t`Code block language: ${currentLabel}. Click to change.`}
              />
            }
          >
            <span>{currentLabel}</span>
            {editable ? <ChevronDown className="size-3 opacity-60" aria-hidden="true" /> : null}
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-56 p-0">
            <Command
              filter={(value, search) => {
                if (!search) return 1;
                return value.toLowerCase().includes(search.toLowerCase()) ? 1 : 0;
              }}
            >
              <CommandInput placeholder={t`Filter languages`} />
              <CommandList>
                <CommandEmpty>{t`No language match.`}</CommandEmpty>
                <CommandGroup>
                  {CODE_BLOCK_LANGUAGES.map((lang) => {
                    const isActive =
                      lang.value === PLAIN_TEXT
                        ? !rawLanguage || normalized === PLAIN_TEXT
                        : normalized === lang.value;
                    return (
                      <CommandItem
                        key={lang.value}
                        value={`${displayLabel(lang)} ${lang.label} ${lang.value} ${lang.aliases?.join(' ') ?? ''}`}
                        onSelect={() => {
                          const next = lang.value === PLAIN_TEXT ? null : lang.value;
                          updateFenceInfo({ language: next });
                          setOpen(false);
                          editor.commands.focus();
                        }}
                      >
                        <span className="flex-1">{displayLabel(lang)}</span>
                        {isActive ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>

        {editable && previewActive ? (
          <button
            type="button"
            className="ok-codeblock-chrome-btn"
            aria-label={t`Edit source`}
            data-testid="ok-codeblock-edit-btn"
            onPointerEnter={preloadCodePreviewEditModal}
            onFocus={preloadCodePreviewEditModal}
            onClick={() => setEditOpen(true)}
          >
            <Pencil className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}

        {editable && previewRenderable ? (
          <button
            type="button"
            className="ok-codeblock-chrome-btn"
            data-active={previewToggled ? 'true' : undefined}
            aria-pressed={previewToggled}
            aria-label={previewToggled ? t`Hide HTML preview` : t`Show HTML preview`}
            onClick={handleTogglePreview}
          >
            {previewToggled ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        ) : null}

        {editable ? (
          <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  className="ok-codeblock-chrome-btn"
                  data-active={title ? 'true' : undefined}
                  aria-label={t`Code block settings`}
                />
              }
            >
              <Settings2 className="size-3.5" aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={6} className="w-64 p-3">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={titleInputId}
                  className="text-2xs font-mono uppercase tracking-wide text-muted-foreground"
                >
                  <Trans>Title</Trans>
                </label>
                <Input
                  id={titleInputId}
                  type="text"
                  value={title ?? ''}
                  placeholder={t`e.g. server.ts`}
                  data-testid="ok-codeblock-title-input"
                  aria-describedby={titleHelpId}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === 'Escape') {
                      e.preventDefault();
                      setSettingsOpen(false);
                    }
                  }}
                  className="h-8"
                />
                <p id={titleHelpId} className="text-2xs text-muted-foreground">
                  <Trans>
                    Shows above the code body. Round-trips as `title="..."` in markdown.
                  </Trans>
                </p>
              </div>
            </PopoverContent>
          </Popover>
        ) : null}

        {isEmbedded || !editable ? null : (
          <button
            type="button"
            className="ok-codeblock-chrome-btn"
            aria-label={
              commentReachesAgents
                ? t`Comment or ask AI about this code block`
                : t`Comment on this code block`
            }
            data-testid="ok-codeblock-ask-ai-btn"
            onClick={() => {
              if (!selectionIsInsideThisBlock()) {
                const pos = typeof getPos === 'function' ? getPos() : undefined;
                if (typeof pos !== 'number') return;
                try {
                  editor.commands.setNodeSelection(pos);
                } catch (err) {
                  if (!(err instanceof RangeError)) throw err;
                  console.warn('[CodeBlockView] Ask AI failed — position race', err);
                  return;
                }
              }
              requestAnimationFrame(() => emitStartComment(editor));
            }}
          >
            <CommentIcon className="size-3.5" aria-hidden="true" />
          </button>
        )}

        <CopyButton face="code-block" action={copyCode} label={t`Copy code`} />

        {editable ? (
          <button
            type="button"
            className="ok-codeblock-chrome-btn ok-codeblock-chrome-btn--delete"
            aria-label={t`Delete code block`}
            onClick={handleDelete}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {editable && previewActive ? (
        <LazyCodePreviewEditModal
          open={editOpen}
          onOpenChange={setEditOpen}
          initialValue={node.textContent}
          language={normalized === 'xml' ? 'html' : 'plain'}
          title={t`Edit source`}
          renderPreview={(value) => <EditPreview {...previewProps(value)} />}
          onSave={handleEditSave}
        />
      ) : null}
    </NodeViewWrapper>
  );
}
