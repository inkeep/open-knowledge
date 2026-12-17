import { getOverflowAncestors } from '@floating-ui/dom';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  FLASH_DEBOUNCE_MS,
  FLASH_DURATION_MS,
  hasNewEntries,
  latestActivityEntry,
} from '@inkeep/openknowledge-core/constants/activity';
import type { AgentFlashEntry } from '@inkeep/openknowledge-core/types/awareness';
import { deriveIconColor, humanCaretColor } from '@inkeep/openknowledge-core/utils/identity';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { t } from '@lingui/core/macro';
import { type AnyExtension, Editor, type EditorOptions, Extension, isMacOS } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import Placeholder from '@tiptap/extension-placeholder';
import { Plugin } from '@tiptap/pm/state';
import { initProseMirrorDoc, ySyncPluginKey } from '@tiptap/y-tiptap';
import { type FC, use, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SelectionAnnouncer } from '@/components/editor/SelectionAnnouncer';
import { createResizeThrottle } from '@/components/terminal-resize-throttle';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { canEditDocument, DocumentEditsContext, useDocumentAccess } from './document-access';
import {
  claimTiptapEditor,
  clearRenameSnapshot,
  editorScrollContainerOf,
  peekRenameSnapshot,
  releaseTiptapEditor,
} from './editor-cache';
import { InteractionLayerView } from './interaction-layer';
import { getInteractionLayer } from './interaction-layer-host';
import {
  isReadOnlyDocumentProvider,
  isReceivingReadOnlyDocumentUpdate,
} from './read-only-document';
import { claimRenameFocus, finishRenameFocus } from './rename-focus-intent';

const editorCtorStartTimes = new WeakMap<object, number>();

import { type Transaction as PMTransaction, TextSelection } from '@tiptap/pm/state';
import type { EditorView as PMEditorView } from '@tiptap/pm/view';
import { CommentAnchorLayer } from '@/comments/anchor-decorations';
import { CommentMarginRail } from '@/comments/CommentMarginRail';
import { CommentSelectionAffordance } from '@/comments/CommentSelectionAffordance';
import { CommentsBoundary } from '@/comments/CommentsBoundary';
import { useCommentDocumentId } from '@/comments/document-id';
import { noteWritableEditorFocused } from '@/components/launcher/creation-timing';
import {
  OUTLINE_NAV_BREADCRUMB,
  OUTLINE_NAV_EVENT,
  OUTLINE_NAV_SETTLED_BREADCRUMB,
  type OutlineNavDetail,
} from '@/components/OutlinePanel';
import {
  arrivalSelectionFor,
  claimArrivalEditorFocus,
  handFocusToMovedPage,
  isMovingArrivalPage,
  subscribeArrivalEditorFocus,
} from '@/lib/arrival-editor-focus';
import { getBrainScope } from '@/lib/brain-scope';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import { anchorFromHash } from '@/lib/doc-hash';
import { claimNoteWindowInitialFocus } from '@/lib/note-window-focus';
import { mark } from '@/lib/perf';
import { wrapExtensionsWithTiming } from '@/lib/perf/cold-mount-instrumentation';
import { useSingleFileMode } from '@/lib/single-file-mode';
import {
  agentFlashFollowWriter,
  followAgentEdit,
  mayFollowAgentEdit,
} from '../presence/follow-target-store';
import { useIdentity } from '../presence/identity';
import { registerEditor, unregisterEditor } from './active-editor';
import { changedRangeIsOnScreen, followPlacement, scrollTargetOf } from './agent-follow-scroll';
import { REPEAT_ANCHOR_NAV_EVENT } from './anchor-navigation-event';
import { findAnchorTarget } from './anchor-target';
import { getAwarenessHeartbeat } from './awareness-heartbeat-runtime';
import { buildAwarenessUser, buildEditorAwarenessState } from './awareness-user';
import { bindingStalenessGuardPlugin, type WedgeDetail } from './binding-staleness-guard';
import { AskAiSelectionBox } from './bubble-menu/AskAiSelectionBox';
import { BubbleMenuBar } from './bubble-menu/BubbleMenuBar';
import { createEditorClipboard, type EditorClipboard } from './clipboard/index.ts';
import {
  collaborationCursorOverlayPlugin,
  type RemoteCaretElements,
  type RemoteCursorUser,
} from './collaboration-cursor-overlay';
import {
  bindCaretClickActivity,
  bindTemporaryCaretLabels,
  revealCaretLabel,
} from './cursor-label-visibility';
import { useDocumentContext } from './DocumentContext';
import { recordWysiwygEditOperations } from './diagnostic-edit-operations';
import { EditorDocumentActivityProvider } from './document-activity-context';
import { EditorContent } from './EditorContent';
import {
  isLocalUserActivityOrigin,
  isUserIntentOrigin,
} from './extensions/autonomous-fragment-edit.ts';
import { createBareHtmlImageDecoration } from './extensions/bare-html-image-decoration';
import { setEditorDocument, setEditorPath } from './extensions/doc-context.ts';
import { setEditorSingleFileMode, setEditorSourceMode } from './extensions/editor-mode-context.ts';
import { FrozenTableHeaders } from './extensions/frozen-table-headers.ts';
import { LineNavigation } from './extensions/line-navigation.ts';
import { takePastedImageFiles } from './extensions/pasted-file-upload.ts';
import { scopeExtensionsToDocument, sharedExtensions } from './extensions/shared.ts';
import { SidebarDropInsert } from './extensions/sidebar-drop-insert';
import { SkillPathLinks } from './extensions/skill-path-links';
import { cachedUserMentionName } from './extensions/user-mention';
import { startHeadingLanding } from './heading-landing';
import {
  markHumanPresenceActivity,
  registerHumanPresenceActivityPublisher,
  retainBrainHumanPresence,
} from './human-presence-activity';
import { uploadDecorationPlugin } from './image-upload/index.ts';
import { type LandingHandle, startLanding } from './landing-controller';
import { startWysiwygLanding } from './mode-switch-landing';
import { getMountId } from './mount-id-registry';
import { mountTiptapEditorPromise } from './mount-promise';
import { markUserTyping } from './observers';
import { editorOutline, editorRowIndex, outlineRowHeadings } from './outline-heading-target';
import {
  AGENT_INSERT_FLASH_ACTIVATION_MS,
  AGENT_INSERT_FLASH_MS,
  agentInsertFlashKey,
  blockRangeToPositions,
  computeChangedRange,
  createAgentInsertFlashPlugin,
} from './plugins/agent-insert-flash';
import { isUserIntentPmTransaction, requestPreviewTabPromotion } from './preview-tab-promotion';
import { isScrollRestoreSuppressed } from './scroll-restore-coordination';
import {
  markSelectionContextPending,
  publishSelectionContext,
  selectionSnapshotFromWysiwyg,
} from './selection-context';
import {
  publishSelectionStats,
  SELECTION_STATS_DEBOUNCE_MS,
  selectionStatsFromWysiwyg,
} from './selection-stats';
import {
  consumePendingWysiwygNavigation,
  peekPendingWysiwygNavigation,
} from './source-editor-navigation';
import { TableCellHandles } from './table-controls/TableCellHandles';
import { attachTypingBurstDetector } from './typing-burst-detector';
import { editorVisibleBand } from './utils/editor-visible-region';
import { getEditorView } from './utils/get-editor-view';
import { walkCurrencyExtension } from './walk-currency-extension';

function renderCursor(user: RemoteCursorUser, clientId: number): RemoteCaretElements {
  const caret = document.createElement('span');
  caret.classList.add('collaboration-cursor__caret');
  caret.style.setProperty('--presence-caret', humanCaretColor(user.color));
  caret.style.setProperty('--presence-fill', user.color);
  if (user.principalId) caret.dataset.presencePrincipalId = user.principalId;
  caret.dataset.presenceClientId = String(clientId);

  const label = document.createElement('div');
  label.classList.add('collaboration-cursor__label');
  label.style.backgroundColor = user.color;
  label.style.color = deriveIconColor(user.color);
  label.textContent = user.name;
  revealCaretLabel(label);

  return { caret, label };
}

function renderSelection(user: RemoteCursorUser): { class: string; style?: string } {
  return /^#[0-9a-f]{6}$/i.test(user.color)
    ? { class: 'collaboration-cursor__selection', style: `--presence-fill: ${user.color}` }
    : { class: 'collaboration-cursor__selection' };
}

interface AgentFlashState {
  state: 'idle' | 'editing' | 'settled';
  count: number;
  lastFiredAt: number | null;
  position: 'append' | 'prepend';
  lastAgentId: string | null;
}

const INITIAL_FLASH_STATE: AgentFlashState = {
  state: 'idle',
  count: 0,
  lastFiredAt: null,
  position: 'append',
  lastAgentId: null,
};

function freshestFlashEntry(
  activityMap: { entries(): IterableIterator<[string, unknown]> },
  sinceMs: number,
): { key: string; entry: AgentFlashEntry } | null {
  let best: { key: string; entry: AgentFlashEntry } | null = null;
  let bestStamp = Number.NEGATIVE_INFINITY;
  for (const [id, value] of activityMap.entries()) {
    const entry = value as AgentFlashEntry;
    const stamp = entry?.timestamp;
    if (typeof stamp !== 'number' || stamp <= sinceMs) continue;
    if (stamp > bestStamp) {
      best = { key: `${id}:${stamp}`, entry };
      bestStamp = stamp;
    }
  }
  return best;
}

const ANCHOR_SCROLL_MAX_ATTEMPTS = 100;
const ANCHOR_SCROLL_RETRY_MS = 100;

const OUTLINE_NAV_SETTLE_MS = 600;
const EDITOR_ACTIVITY_INTERVAL_MS = 50;

interface TiptapEditorProps {
  provider: HocuspocusProvider;
  placeholder?: string;
  isSourceMode: boolean;
  portalTarget: HTMLElement;
  canClaimRenameFocus?: boolean;
  renameFocusSettled?: boolean;
}

type EditorContentBindingState = Editor & {
  contentComponent: unknown | null;
  isEditorContentInitialized: boolean;
};

function hasEditorContentBindingState(editor: Editor): editor is EditorContentBindingState {
  return 'contentComponent' in editor && 'isEditorContentInitialized' in editor;
}

function repairDetachedEditorContent(editor: Editor, portalTarget: HTMLElement): boolean {
  const view = getEditorView(editor);
  if (!view || portalTarget.contains(view.dom)) return false;

  if (!hasEditorContentBindingState(editor)) {
    console.warn(
      '[TiptapEditor] TipTap EditorContent binding fields missing; detached editor repair skipped',
    );
    return false;
  }

  const editorWithContent = editor;
  if (editorWithContent.contentComponent == null) return false;

  try {
    view.setProps({ nodeViews: {} });
  } catch {}
  editorWithContent.contentComponent = null;
  editorWithContent.isEditorContentInitialized = false;
  return true;
}

type ProsemirrorMapping = ReturnType<typeof initProseMirrorDoc>['mapping'];

function buildClipboardState(): EditorClipboard {
  return createEditorClipboard({
    resolveUserMentionName: cachedUserMentionName,
    takePastedImageFiles,
  });
}

interface BuildEditorOptionsArgs {
  provider: HocuspocusProvider;
  placeholder?: string;
  clipboard: EditorClipboard;
  ctorStart: number;
  prebuiltMapping?: ProsemirrorMapping;
  onWedged?: (detail: WedgeDetail) => void;
}

interface PrewarmBoundCollaboration {
  collaboration: AnyExtension;
  guard: AnyExtension[];
}

function buildPrewarmBoundCollaboration(
  provider: HocuspocusProvider,
  prebuiltMapping: ProsemirrorMapping | undefined,
): PrewarmBoundCollaboration {
  if (!prebuiltMapping) {
    return { collaboration: Collaboration.configure({ document: provider.document }), guard: [] };
  }
  return {
    collaboration: Collaboration.configure({
      document: provider.document,
      ySyncOptions: { mapping: prebuiltMapping },
    }),
    guard: [
      walkCurrencyExtension({
        fragment: provider.document.getXmlFragment('default'),
        documentPath: provider.configuration.name ?? '',
      }),
    ],
  };
}

function isRemoteDocumentChange(transaction: PMTransaction): boolean {
  const syncMeta = transaction.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
  return syncMeta?.isChangeOrigin === true;
}

export function buildExtensionList(args: BuildEditorOptionsArgs): AnyExtension[] {
  const { provider, placeholder, prebuiltMapping, onWedged } = args;
  const { collaboration, guard } = buildPrewarmBoundCollaboration(provider, prebuiltMapping);
  return [
    ...scopeExtensionsToDocument(sharedExtensions, provider.configuration.name ?? ''),
    createBareHtmlImageDecoration(provider.configuration.name ?? ''),
    Placeholder.configure({
      placeholder: () => placeholder ?? t`Type '/' for commands`,
      showOnlyCurrent: true,
    }),
    SkillPathLinks.configure({ documentPath: provider.configuration.name ?? '' }),
    SidebarDropInsert.configure({ documentPath: provider.configuration.name ?? '' }),
    collaboration,
    ...(isReadOnlyDocumentProvider(provider)
      ? [
          Extension.create({
            name: 'readOnlyDocument',
            addProseMirrorPlugins() {
              return [
                new Plugin({
                  filterTransaction: (transaction) =>
                    !transaction.docChanged || isReceivingReadOnlyDocumentUpdate(provider),
                }),
              ];
            },
          }),
        ]
      : [
          Extension.create({
            name: 'viewOnlyDocument',
            addProseMirrorPlugins() {
              return [
                new Plugin({
                  filterTransaction: (transaction) =>
                    canEditDocument(provider) ||
                    !transaction.docChanged ||
                    isRemoteDocumentChange(transaction),
                }),
              ];
            },
          }),
        ]),
    Extension.create({
      name: 'imageUploadDecoration',
      addProseMirrorPlugins() {
        return [uploadDecorationPlugin];
      },
    }),
    Extension.create({
      name: 'collaborationCursor',
      addProseMirrorPlugins() {
        const awareness = provider.awareness;
        if (!awareness) {
          throw new Error(
            '[TiptapEditor] HocuspocusProvider has no awareness instance — cursor plugin cannot initialize',
          );
        }
        return [
          collaborationCursorOverlayPlugin(awareness, {
            caretBuilder: renderCursor,
            selectionBuilder: renderSelection,
          }),
        ];
      },
    }),
    Extension.create({
      name: 'bindingStalenessGuard',
      addProseMirrorPlugins() {
        return [
          bindingStalenessGuardPlugin({
            fragment: provider.document.getXmlFragment('default'),
            documentPath: provider.configuration.name ?? '',
            onWedged: onWedged ?? (() => {}),
          }),
        ];
      },
    }),
    ...guard,
    FrozenTableHeaders,
    LineNavigation.configure({
      documentPath: provider.configuration.name ?? '',
      getSource: () => provider.document.getText('source').toString(),
    }),
  ];
}

function admitFocusedTextCaret(view: PMEditorView, event: KeyboardEvent): void {
  const isLineEndKey =
    !event.altKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    (isMacOS()
      ? event.key === 'ArrowRight' && event.metaKey
      : event.key === 'End' && !event.metaKey);
  if (
    event.isComposing ||
    view.composing ||
    !view.editable ||
    event.altKey ||
    event.ctrlKey ||
    event.shiftKey ||
    (!isLineEndKey && (event.metaKey || event.key.length !== 1)) ||
    !view.hasFocus() ||
    !(view.state.selection instanceof TextSelection) ||
    !view.state.selection.empty
  ) {
    return;
  }

  const domSelection = view.dom.ownerDocument.getSelection();
  const focusNode = domSelection?.focusNode;
  if (!domSelection?.isCollapsed || !focusNode || !view.dom.contains(focusNode)) return;
  const focusElement =
    focusNode.nodeType === Node.ELEMENT_NODE ? (focusNode as Element) : focusNode.parentElement;
  if (focusElement?.closest('[contenteditable="false"]')) return;

  const pos = view.posAtDOM(focusNode, domSelection.focusOffset, 1);
  const $pos = view.state.doc.resolve(pos);
  if (!$pos.parent.isTextblock) return;
  const nextSelection =
    view.someProp('createSelectionBetween', (create) => create(view, $pos, $pos)) ??
    TextSelection.between($pos, $pos, 1);
  if (!(nextSelection instanceof TextSelection) || !nextSelection.empty) return;
  if (focusNode.nodeType === Node.ELEMENT_NODE) {
    const element = focusNode as Element;
    const textNode = view.dom.ownerDocument
      .createTreeWalker(element, NodeFilter.SHOW_TEXT)
      .nextNode();
    if (
      textNode &&
      !textNode.parentElement?.closest('[contenteditable="false"]') &&
      view.posAtDOM(textNode, 0, 1) === pos
    ) {
      const range = view.dom.ownerDocument.createRange();
      range.setStart(textNode, 0);
      range.collapse(true);
      domSelection.removeAllRanges();
      domSelection.addRange(range);
    }
  }
  if (pos === view.state.selection.head) return;
  view.dispatch(view.state.tr.setSelection(nextSelection));
}

function caretBlockIsVisible(view: PMEditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty || selection.$head.depth !== 1)
    return false;
  const block = view.nodeDOM(selection.$head.before());
  if (
    !(block instanceof HTMLElement) ||
    block.parentElement !== view.dom ||
    block.childElementCount !== 0 ||
    !block.matches('p,h1,h2,h3,h4,h5,h6')
  )
    return false;
  const viewport = window.visualViewport;
  if (viewport?.scale !== 1 || !editorScrollContainerOf(view.dom)) return false;
  if (block.scrollWidth > block.clientWidth) return false;
  const rect = block.getBoundingClientRect();
  if (
    rect.left <= 0 ||
    rect.top <= 0 ||
    rect.right >= viewport.width ||
    rect.bottom >= viewport.height
  )
    return false;

  for (const ancestor of getOverflowAncestors(block, [], false)) {
    if (!(ancestor instanceof Element)) continue;
    const bounds = ancestor.getBoundingClientRect();
    const left = bounds.left + ancestor.clientLeft;
    const top = bounds.top + ancestor.clientTop;
    if (rect.left <= left || rect.right >= left + ancestor.clientWidth) return false;
    if (rect.top <= top || rect.bottom >= top + ancestor.clientHeight) return false;
  }
  return true;
}

function buildEditorOptions(args: BuildEditorOptionsArgs): Partial<EditorOptions> {
  const { provider, placeholder, clipboard, ctorStart } = args;
  return {
    editable: canEditDocument(provider),
    onBeforeCreate: ({ editor }) => {
      editorCtorStartTimes.set(editor, ctorStart);
    },
    onCreate: ({ editor }) => {
      clipboard.attach(editor.view);
      const start = editorCtorStartTimes.get(editor);
      editorCtorStartTimes.delete(editor);
      if (start == null) return;
      const now = performance.now();
      mark(
        'ok/editor/create-tiptap',
        {
          documentPath: provider.configuration.name ?? 'unknown',
          ytextLength: provider.document.getText('source').length,
        },
        { startTime: start, duration: Math.max(0, now - start) },
      );
    },
    editorProps: {
      attributes: {
        class: 'pt-4 pb-4 h-full',
        ...(placeholder === undefined ? {} : { 'data-empty-placeholder': placeholder }),
      },
      ...clipboard.editorProps,
      handleScrollToSelection: caretBlockIsVisible,
      handleDOMEvents: {
        ...clipboard.editorProps.handleDOMEvents,
        keydown: (view, event: Event) => {
          if (event instanceof KeyboardEvent) admitFocusedTextCaret(view, event);
          return false;
        },
      },
    },
    extensions: wrapExtensionsWithTiming(buildExtensionList(args)),
  };
}

interface BuildPatternDConstructorOptionsArgs {
  provider: HocuspocusProvider;
  placeholder?: string;
  clipboard: EditorClipboard;
  ctorStart: number;
  onWedged?: (detail: WedgeDetail) => void;
}

type PatternDConstructorOptions = Partial<EditorOptions> & { element: null };

export function buildPatternDConstructorOptions(
  args: BuildPatternDConstructorOptionsArgs,
): PatternDConstructorOptions {
  const { provider, placeholder, clipboard, ctorStart, onWedged } = args;
  const fragment = provider.document.getXmlFragment('default');
  const prebuiltMapping: ProsemirrorMapping = new Map();
  const baseOptions = buildEditorOptions({
    provider,
    placeholder,
    clipboard,
    ctorStart,
    prebuiltMapping,
    onWedged,
  });
  const baseOnBeforeCreate = baseOptions.onBeforeCreate;
  const baseOnFocus = baseOptions.onFocus;
  return {
    ...baseOptions,
    onFocus: (props) => {
      baseOnFocus?.(props);
      noteWritableEditorFocused();
    },
    onBeforeCreate: (props) => {
      baseOnBeforeCreate?.(props);
      const { editor } = props;
      const { doc, mapping } = initProseMirrorDoc(fragment, editor.schema);
      mapping.forEach((node, key) => {
        prebuiltMapping.set(key, node);
      });
      editor.options.content = doc.toJSON();
    },
    element: null,
  };
}

/**
 * The only editor mount path in the app: Suspense plus `use(mountTiptapEditorPromise(...))` per
 * precedent #activity-suspense-use-promise(module-promise-cache), so `<EditorContent>` only ever sees a fully mounted editor and a mount
 * failure surfaces through `DocumentErrorBoundary`.
 */
export const TiptapEditor: FC<TiptapEditorProps> = ({
  provider,
  placeholder,
  isSourceMode,
  portalTarget,
  canClaimRenameFocus = false,
  renameFocusSettled = true,
}) => {
  const [mountToken] = useState(() => ({}));
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const flashStateRef = useRef(INITIAL_FLASH_STATE);
  const identity = useIdentity();
  const { principal, activePath, recycleDocument, systemProvider } = useDocumentContext();
  const documentPath = provider.configuration.name ?? '';

  const [clipboard] = useState(buildClipboardState);

  const [construct] = useState(() => () => {
    const ctorStart = performance.now();
    const tipTapEditor = new Editor(
      buildPatternDConstructorOptions({
        provider,
        placeholder,
        clipboard,
        ctorStart,
        onWedged: ({ externalSeq, appliedSeq }) => {
          mark('ok/editor/binding-wedge-recycle', { documentPath, externalSeq, appliedSeq });
          recycleDocument(documentPath);
        },
      }),
    );
    return {
      editor: tipTapEditor,
      ydoc: provider.document,
      ytext: provider.document.getText('source'),
      provider,
    };
  });

  const bytes = provider.document.getText('source').length;
  const sizeStats = { viewCount: 0, bytes };

  const mountId = getMountId(documentPath) ?? randomUUID();
  const entry = use(mountTiptapEditorPromise({ documentPath, mountId, construct, sizeStats }));
  const editor = entry.editor;

  useEffect(() => {
    const awareness = provider.awareness;
    if (!awareness) return;
    return bindTemporaryCaretLabels(awareness);
  }, [provider]);

  useEffect(() => {
    const awareness = provider.awareness;
    if (!awareness) return;
    return bindCaretClickActivity(editor.view.dom, awareness);
  }, [editor, provider]);

  useLayoutEffect(() => {
    claimTiptapEditor(entry, mountToken);
  }, [entry, mountToken]);

  useEffect(() => {
    return () => {
      releaseTiptapEditor(entry, mountToken);
    };
  }, [entry, mountToken]);

  return (
    <TiptapEditorChrome
      provider={provider}
      isSourceMode={isSourceMode}
      documentPath={documentPath}
      activePath={activePath}
      identity={identity}
      principal={principal}
      systemProvider={systemProvider}
      editor={editor}
      wrapperRef={wrapperRef}
      flashStateRef={flashStateRef}
      portalTarget={portalTarget}
      canClaimRenameFocus={canClaimRenameFocus}
      renameFocusSettled={renameFocusSettled}
      mountToken={mountToken}
    />
  );
};

interface TiptapEditorChromeProps {
  provider: HocuspocusProvider;
  isSourceMode: boolean;
  documentPath: string;
  activePath: string | null;
  identity: ReturnType<typeof useIdentity>;
  principal: ReturnType<typeof useDocumentContext>['principal'];
  systemProvider: ReturnType<typeof useDocumentContext>['systemProvider'];
  editor: Editor;
  wrapperRef: React.RefObject<HTMLDivElement | null>;
  flashStateRef: React.RefObject<AgentFlashState>;
  portalTarget: HTMLElement;
  canClaimRenameFocus: boolean;
  renameFocusSettled: boolean;
  mountToken: object;
}

const TiptapEditorChrome: FC<TiptapEditorChromeProps> = ({
  provider,
  isSourceMode,
  documentPath,
  activePath,
  identity,
  principal,
  systemProvider,
  editor,
  wrapperRef,
  flashStateRef,
  portalTarget,
  canClaimRenameFocus,
  renameFocusSettled,
  mountToken,
}) => {
  const access = useDocumentAccess(provider);
  useEffect(() => {
    editor.setEditable(access.canEdit, false);
  }, [editor, access.canEdit]);
  const editorPaneOnScreen = useEditorPaneOnScreen();
  const portalSlotRef = useRef<HTMLDivElement | null>(null);
  const commentDocId = useCommentDocumentId(provider);
  const singleFile = useSingleFileMode();
  const [editorContentRevision, setEditorContentRevision] = useState(0);
  useLayoutEffect(() => {
    const slot = portalSlotRef.current;
    if (!slot) return;
    if (portalTarget.parentNode !== slot) slot.appendChild(portalTarget);
  }, [portalTarget]);

  useLayoutEffect(() => {
    if (repairDetachedEditorContent(editor, portalTarget)) {
      setEditorContentRevision((revision) => revision + 1);
    }
  }, [editor, portalTarget]);
  useEffect(() => {
    const documentPath = provider.configuration.name ?? null;
    setEditorPath(editor, documentPath);
    setEditorDocument(editor, provider.document, provider);
    return () => {
      setEditorPath(editor, null);
      setEditorDocument(editor, null);
    };
  }, [editor, provider]);

  useEffect(() => {
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    registerEditor(documentPath, editor);
    return () => unregisterEditor(documentPath, editor);
  }, [editor, provider]);

  useEffect(() => {
    if (isSourceMode) return;
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    if (!peekPendingWysiwygNavigation(documentPath)) return;

    let cancelled = false;
    let landing: LandingHandle | null = null;
    const begin = (): void => {
      queueMicrotask(() => {
        if (cancelled) return;
        const navigation = consumePendingWysiwygNavigation(documentPath);
        if (navigation?.kind !== 'selection-offset') return;
        landing = startWysiwygLanding({
          editor,
          documentPath,
          navigation,
          ydoc: provider.document,
          transition: { from: 'source', to: 'wysiwyg' },
        });
      });
    };
    if (getEditorView(editor)) {
      begin();
    } else {
      editor.on('create', begin);
    }
    return () => {
      cancelled = true;
      editor.off('create', begin);
      landing?.cancel('mode-flip');
    };
  }, [editor, provider, isSourceMode]);

  useEffect(() => {
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const publish = () => {
      timer = null;
      publishSelectionStats(documentPath, 'wysiwyg', selectionStatsFromWysiwyg(editor));
      publishSelectionContext(
        documentPath,
        'wysiwyg',
        selectionSnapshotFromWysiwyg(editor, documentPath),
      );
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(publish, SELECTION_STATS_DEBOUNCE_MS);
      markSelectionContextPending(documentPath, 'wysiwyg', () =>
        selectionSnapshotFromWysiwyg(editor, documentPath),
      );
    };
    publish();
    editor.on('selectionUpdate', schedule);
    editor.on('update', schedule);
    return () => {
      if (timer) clearTimeout(timer);
      editor.off('selectionUpdate', schedule);
      editor.off('update', schedule);
      publishSelectionStats(documentPath, 'wysiwyg', null);
      publishSelectionContext(documentPath, 'wysiwyg', null);
    };
  }, [editor, provider]);

  useEffect(() => {
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    return recordWysiwygEditOperations(editor, documentPath);
  }, [editor, provider]);

  useEffect(() => {
    if (import.meta.env.PROD) return;
    if (!editor) return;
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    const mountId = getMountId(documentPath);
    if (!mountId) return;
    const sampler = attachTypingBurstDetector({
      mode: 'WYSIWYG',
      documentPath,
      mountId,
    });
    const onTransaction = (arg: unknown) => {
      const { transaction } = arg as { transaction: PMTransaction };
      if (!transaction.docChanged) return;
      if (!isUserIntentOrigin(transaction)) return;
      sampler.recordUserInput(0, 1);
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
      sampler.detach();
    };
  }, [editor, provider]);

  useEffect(() => {
    const mark = () => markUserTyping();
    let attachedDom: HTMLElement | null = null;
    const attach = () => {
      if (attachedDom || editor.isDestroyed) return;
      const view = getEditorView(editor);
      if (!view) return;
      attachedDom = view.dom;
      attachedDom.addEventListener('keydown', mark);
      attachedDom.addEventListener('paste', mark);
      attachedDom.addEventListener('drop', mark);
      attachedDom.addEventListener('cut', mark);
    };
    const detach = () => {
      if (!attachedDom) return;
      attachedDom.removeEventListener('keydown', mark);
      attachedDom.removeEventListener('paste', mark);
      attachedDom.removeEventListener('drop', mark);
      attachedDom.removeEventListener('cut', mark);
      attachedDom = null;
    };
    const isMounted = !!getEditorView(editor);
    if (isMounted) {
      attach();
    } else {
      editor.on('create', attach);
    }
    return () => {
      editor.off('create', attach);
      detach();
    };
  }, [editor]);

  useEffect(() => {
    return () => {
      if (editor.isDestroyed || !getEditorView(editor)) return;
      editor.commands.setMeta('hideDragHandle', true);
    };
  }, [editor]);

  useEffect(() => {
    const documentPath = provider.configuration.name;
    if (!documentPath) return;
    const onTransaction = ({ transaction }: { transaction: PMTransaction }) => {
      if (!isUserIntentPmTransaction(transaction)) return;
      requestPreviewTabPromotion(documentPath);
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, provider]);

  useLayoutEffect(() => {
    const focusIfClaimed = () => {
      if (editor.isDestroyed || !getEditorView(editor)) return;
      if (claimNoteWindowInitialFocus()) {
        editor.commands.focus();
        return;
      }
      const brainPath = getBrainScope().brainPath;
      const awaited = arrivalSelectionFor(brainPath, documentPath);
      if (awaited !== null && editor.state.doc.content.size < awaited.head) return;
      const arrival = claimArrivalEditorFocus(brainPath, documentPath);
      if (arrival === null) return;
      if (arrival.selection === null) {
        editor.commands.focus();
        return;
      }
      const end = editor.state.doc.content.size;
      editor.commands.setTextSelection({
        from: Math.min(arrival.selection.anchor, end),
        to: Math.min(arrival.selection.head, end),
      });
      const view = getEditorView(editor);
      view?.focus();
      if (view?.hasFocus() !== true) editor.commands.focus();
    };
    if (getEditorView(editor)) {
      focusIfClaimed();
    } else {
      editor.on('create', focusIfClaimed);
    }
    const stopClaiming = subscribeArrivalEditorFocus(focusIfClaimed);
    editor.on('update', focusIfClaimed);
    let focused = editor.isFocused;
    const noteFocus = () => {
      focused = true;
    };
    const noteBlur = () => {
      if (!isMovingArrivalPage(documentPath)) focused = false;
    };
    editor.on('focus', noteFocus);
    editor.on('blur', noteBlur);
    return () => {
      stopClaiming();
      editor.off('update', focusIfClaimed);
      editor.off('create', focusIfClaimed);
      editor.off('focus', noteFocus);
      editor.off('blur', noteBlur);
      const { anchor, head } = editor.state.selection;
      handFocusToMovedPage(
        getBrainScope().brainPath,
        documentPath,
        focused ? { anchor, head } : null,
      );
    };
  }, [editor, documentPath]);

  useLayoutEffect(() => {
    let fired = false;
    const consume = () => {
      if (fired || editor.isDestroyed) return;
      if (!getEditorView(editor)) return;
      fired = true;
      const selection = peekRenameSnapshot(documentPath)?.selection ?? null;
      if (selection) {
        try {
          const docSize = editor.state.doc.content.size;
          if (selection.type === 'text') {
            const anchor = Math.max(0, Math.min(selection.anchor, docSize));
            const head = Math.max(0, Math.min(selection.head, docSize));
            editor.commands.setTextSelection({ from: anchor, to: head });
          } else {
            const from = Math.max(0, Math.min(selection.from, docSize));
            editor.commands.setNodeSelection(from);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            JSON.stringify({ event: 'ok-editor-selection-restore-failed', documentPath, message }),
          );
          mark('ok/editor/selection-restore-failed', { documentPath, message });
        }
      }
      clearRenameSnapshot(documentPath);
      const view = getEditorView(editor);
      if (view?.dom.isConnected && (editorContentRevision > 0 || portalTarget.contains(view.dom))) {
        claimRenameFocus(
          documentPath,
          'wysiwyg',
          canClaimRenameFocus,
          mountToken,
          view.dom,
          renameFocusSettled,
          () => view.focus(),
        );
      }
    };
    if (getEditorView(editor)) {
      consume();
      return undefined;
    }
    editor.on('create', consume);
    return () => {
      editor.off('create', consume);
    };
  }, [
    editor,
    documentPath,
    canClaimRenameFocus,
    editorContentRevision,
    portalTarget,
    renameFocusSettled,
    mountToken,
  ]);

  useEffect(() => {
    if (!canClaimRenameFocus || !renameFocusSettled) return;
    const view = getEditorView(editor);
    if (!view?.dom.isConnected || !(editorContentRevision > 0 || portalTarget.contains(view.dom))) {
      return;
    }
    claimRenameFocus(
      documentPath,
      'wysiwyg',
      canClaimRenameFocus,
      mountToken,
      view.dom,
      renameFocusSettled,
      () => view.focus(),
    );
    finishRenameFocus(mountToken, view.dom);
  }, [
    editor,
    documentPath,
    canClaimRenameFocus,
    renameFocusSettled,
    mountToken,
    editorContentRevision,
    portalTarget,
  ]);

  useEffect(() => {
    const activityMap = provider.document.getMap('agent-flash');
    let lastSeenTimestamp = Date.now();
    let lastFlashTime = 0;
    let pendingTimeout: number | null = null;
    let flashEndTimeout: number | null = null;
    let flashSettledTimeout: number | null = null;

    const getLatestActivity = (): {
      agentId: string;
      type: string;
      description?: string;
    } | null => {
      const latest = latestActivityEntry(activityMap);
      if (!latest) return null;
      return {
        agentId: latest.agentId ?? 'unknown',
        type: latest.type ?? 'insert',
        description: latest.description,
      };
    };

    const applyFlashStateToDom = (state: AgentFlashState) => {
      flashStateRef.current = state;
      if (import.meta.env.DEV) {
        window.__agentFlashState = state;
      }
      const el = wrapperRef.current;
      if (el) {
        el.setAttribute('data-agent-flash-state', state.state);
        el.setAttribute('data-agent-flash-count', String(state.count));
        el.setAttribute('data-agent-flash-position', state.position);
        el.setAttribute('data-agent-flash-agent-id', state.lastAgentId ?? '');
      }
    };

    const triggerFlash = () => {
      const latest = getLatestActivity();
      const position: 'append' | 'prepend' = latest?.description?.toLowerCase().includes('prepend')
        ? 'prepend'
        : 'append';

      const nextState: AgentFlashState = {
        state: 'editing',
        count: (flashStateRef.current?.count ?? 0) + 1,
        lastFiredAt: Date.now(),
        position,
        lastAgentId: latest?.agentId ?? null,
      };

      applyFlashStateToDom(nextState);
      document.dispatchEvent(new CustomEvent('agent-flash', { detail: nextState }));

      if (flashEndTimeout) clearTimeout(flashEndTimeout);
      if (flashSettledTimeout) clearTimeout(flashSettledTimeout);

      flashEndTimeout = window.setTimeout(() => {
        const settledState: AgentFlashState = { ...nextState, state: 'settled' };
        applyFlashStateToDom(settledState);
        document.dispatchEvent(new CustomEvent('agent-flash-end', { detail: settledState }));

        flashSettledTimeout = window.setTimeout(() => {
          applyFlashStateToDom({ ...settledState, state: 'idle' });
        }, 300);
      }, FLASH_DURATION_MS);
    };

    applyFlashStateToDom(INITIAL_FLASH_STATE);

    const observer = () => {
      if (!hasNewEntries(activityMap, lastSeenTimestamp)) return;

      if (document.visibilityState !== 'visible') return;

      const now = Date.now();
      lastSeenTimestamp = now;

      if (now - lastFlashTime < FLASH_DEBOUNCE_MS) {
        if (!pendingTimeout) {
          const delay = FLASH_DEBOUNCE_MS - (now - lastFlashTime);
          pendingTimeout = window.setTimeout(() => {
            pendingTimeout = null;
            lastFlashTime = Date.now();
            triggerFlash();
          }, delay);
        }
        return;
      }

      lastFlashTime = now;
      triggerFlash();
    };

    activityMap.observe(observer);

    const visibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        if (hasNewEntries(activityMap, lastSeenTimestamp)) {
          lastSeenTimestamp = Date.now();
          lastFlashTime = Date.now();
          triggerFlash();
        }
      } else {
        lastSeenTimestamp = Date.now();
      }
    };
    document.addEventListener('visibilitychange', visibilityHandler);

    return () => {
      activityMap.unobserve(observer);
      document.removeEventListener('visibilitychange', visibilityHandler);
      if (pendingTimeout) clearTimeout(pendingTimeout);
      if (flashEndTimeout) clearTimeout(flashEndTimeout);
      if (flashSettledTimeout) clearTimeout(flashSettledTimeout);
    };
  }, [provider.document, flashStateRef, wrapperRef]);

  const lastAgentFlashKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const plugin = createAgentInsertFlashPlugin();
    const activityMap = provider.document.getMap('agent-flash');
    let sweepTimeout: number | null = null;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || editor.isDestroyed) return;
      editor.registerPlugin(plugin);
    });
    const followUpTimers: number[] = [];
    let followLanding: LandingHandle | null = null;
    const liveView = (): PMEditorView | null =>
      (editor as unknown as { editorView?: PMEditorView }).editorView ?? null;

    const flashAndScroll = (
      view: PMEditorView,
      from: number,
      to: number,
      followChange: boolean,
      writer: string | null,
      live: boolean,
    ): void => {
      view.dispatch(
        view.state.tr.setMeta(agentInsertFlashKey, { add: { from, to }, now: Date.now() }),
      );
      if (sweepTimeout !== null) clearTimeout(sweepTimeout);
      sweepTimeout = window.setTimeout(() => {
        sweepTimeout = null;
        const sweepView = liveView();
        if (sweepView == null) return;
        sweepView.dispatch(
          sweepView.state.tr.setMeta(agentInsertFlashKey, { now: Date.now(), sweep: true }),
        );
      }, AGENT_INSERT_FLASH_MS + 50);

      if (!followChange || writer === null) return;
      if (document.visibilityState !== 'visible') return;
      if (view.hasFocus()) return;
      if (view.dom.closest('[data-editor-pane-panel][inert]')) return;
      if (!mayFollowAgentEdit(writer)) return;
      if (live) followAgentEdit(writer);
      const clampedPos = (sv: PMEditorView, pos: number): number =>
        Math.max(0, Math.min(pos, sv.state.doc.content.size - 1));
      const changedExtent = (sv: PMEditorView): { top: number; bottom: number } | null => {
        try {
          const start = sv.coordsAtPos(clampedPos(sv, from));
          const end = sv.coordsAtPos(clampedPos(sv, to));
          return { top: Math.min(start.top, end.top), bottom: Math.max(start.bottom, end.bottom) };
        } catch {
          return null;
        }
      };
      const scrollToChange = (): void => {
        const sv = liveView();
        if (
          sv == null ||
          sv.hasFocus() ||
          document.visibilityState !== 'visible' ||
          sv.dom.closest('[data-editor-pane-panel][inert]')
        )
          return;
        if (followLanding !== null || isScrollRestoreSuppressed(documentPath)) return;
        const range = changedExtent(sv);
        if (range === null) return;
        const region = editorVisibleBand(editor, clampedPos(sv, from));
        if (changedRangeIsOnScreen(range, region)) return;
        const container = editorScrollContainerOf(sv.dom);
        if (container === null) return;
        followLanding = startLanding({
          documentPath,
          container,
          contentColumn: sv.dom,
          measureTarget: () => {
            const extent = changedExtent(sv);
            if (extent === null) return null;
            return scrollTargetOf(extent, {
              top: container.getBoundingClientRect().top,
              scrollTop: container.scrollTop,
            });
          },
          placement: followPlacement(range, region),
          intent: 'toggle',
          grade: 'exact',
          landedMode: 'wysiwyg',
          onOutcome: () => {
            followLanding = null;
          },
        });
      };
      requestAnimationFrame(scrollToChange);
      followUpTimers.push(
        window.setTimeout(scrollToChange, 250),
        window.setTimeout(scrollToChange, 550),
      );
    };

    const onTransaction = ({ transaction }: { transaction: PMTransaction }) => {
      if (!transaction.docChanged) return;
      const syncMeta = transaction.getMeta(ySyncPluginKey) as
        | { isChangeOrigin?: boolean }
        | undefined;
      if (syncMeta?.isChangeOrigin !== true) return;
      if (!hasNewEntries(activityMap, Date.now() - AGENT_INSERT_FLASH_MS)) return;
      if (documentPath !== activePath) return;
      const fresh = freshestFlashEntry(activityMap, Date.now() - AGENT_INSERT_FLASH_MS);
      if (fresh !== null && fresh.key === lastAgentFlashKeyRef.current) return;
      const range = computeChangedRange(transaction.before, transaction.doc);
      if (range === null) return;
      const view = liveView();
      if (view == null) return;
      if (fresh !== null) lastAgentFlashKeyRef.current = fresh.key;
      flashAndScroll(
        view,
        range.from,
        range.to,
        true,
        fresh === null ? null : agentFlashFollowWriter(fresh.entry),
        true,
      );
    };
    editor.on('transaction', onTransaction);

    const replayFromEntry = (): void => {
      if (disposed || documentPath !== activePath) return;
      const view = liveView();
      if (view == null) return;
      const fresh = freshestFlashEntry(activityMap, Date.now() - AGENT_INSERT_FLASH_ACTIVATION_MS);
      if (fresh === null || fresh.key === lastAgentFlashKeyRef.current) return;
      const blocks = fresh.entry.changedBlocks;
      if (blocks === undefined) return;
      const range = blockRangeToPositions(view.state.doc, blocks.from, blocks.to);
      if (range === null) return;
      lastAgentFlashKeyRef.current = fresh.key;
      flashAndScroll(
        view,
        range.from,
        range.to,
        view.dom.closest('[data-editor-pane-projected]') === null,
        agentFlashFollowWriter(fresh.entry),
        false,
      );
    };
    const activationRaf = requestAnimationFrame(replayFromEntry);
    const onSynced = (): void => {
      requestAnimationFrame(replayFromEntry);
    };
    provider.on('synced', onSynced);

    return () => {
      disposed = true;
      editor.off('transaction', onTransaction);
      provider.off('synced', onSynced);
      cancelAnimationFrame(activationRaf);
      if (sweepTimeout !== null) clearTimeout(sweepTimeout);
      for (const timer of followUpTimers) clearTimeout(timer);
      followLanding?.cancel('superseded');
      editor.unregisterPlugin(agentInsertFlashKey);
    };
  }, [editor, provider.document, documentPath, activePath, provider.on, provider.off]);

  useEffect(() => {
    if (isSourceMode) return;
    let attempts = 0;
    let timeoutId: number | undefined;
    let pendingAnchor: string | null = null;
    let pendingHash: string | null = null;
    let handledHash: string | null = null;
    let landing: LandingHandle | null = null;

    function retryOrGiveUp() {
      if (attempts < ANCHOR_SCROLL_MAX_ATTEMPTS) {
        attempts += 1;
        timeoutId = window.setTimeout(tryScroll, ANCHOR_SCROLL_RETRY_MS);
        return;
      }
      pendingAnchor = null;
      pendingHash = null;
      attempts = 0;
    }

    function scrollAnchorIntoView(anchor: string): boolean {
      const realView = getEditorView(editor);
      const el = realView ? findAnchorTarget(realView.dom, anchor) : null;
      if (!el) return false;
      const view = getEditorView(editor);
      if (!view) return false;
      landing?.cancel('superseded');
      const started = startHeadingLanding(
        documentPath,
        el,
        editorScrollContainerOf(view.dom),
        view.dom,
        'deep-link',
      );
      landing = started.landing;
      return started.accepted;
    }

    function tryScroll() {
      if (!pendingAnchor) return;
      if (documentPath !== activePath) return;
      const anchor = pendingAnchor;
      const hash = pendingHash;
      if (!hash) {
        retryOrGiveUp();
        return;
      }
      if (scrollAnchorIntoView(anchor)) {
        handledHash = hash;
        pendingAnchor = null;
        pendingHash = null;
        attempts = 0;
      } else {
        retryOrGiveUp();
      }
    }

    function scheduleScrollFromHash() {
      if (documentPath !== activePath) return;
      const hash = currentRoute();
      if (!pendingAnchor && handledHash === hash) return;
      const anchor = anchorFromHash(hash);
      if (!anchor) {
        handledHash = hash;
        return;
      }
      pendingAnchor = anchor;
      pendingHash = hash;
      attempts = 0;
      landing?.cancel('superseded');
      landing = null;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      tryScroll();
    }

    function retryPendingOrSchedule() {
      if (documentPath !== activePath) return;
      if (pendingAnchor) {
        tryScroll();
        return;
      }
      scheduleScrollFromHash();
    }

    function repeatScrollFromHash() {
      handledHash = null;
      scheduleScrollFromHash();
    }

    scheduleScrollFromHash();
    function onOutlineNavigation(event: Event) {
      const detail = (event as CustomEvent<OutlineNavDetail>).detail;
      if (detail?.documentPath !== documentPath || detail.mode !== 'wysiwyg') return;
      handledHash = currentRoute();
      landing?.cancel('superseded');
      landing = null;
      pendingAnchor = null;
      pendingHash = null;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    }
    window.addEventListener(OUTLINE_NAV_EVENT, onOutlineNavigation);
    provider.on('synced', retryPendingOrSchedule);
    editor.on('transaction', retryPendingOrSchedule);
    const unsubscribeRoute = subscribeRoute(scheduleScrollFromHash);
    window.addEventListener(REPEAT_ANCHOR_NAV_EVENT, repeatScrollFromHash);

    return () => {
      landing?.cancel('mode-flip');
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      provider.off('synced', retryPendingOrSchedule);
      editor.off('transaction', retryPendingOrSchedule);
      unsubscribeRoute();
      window.removeEventListener(OUTLINE_NAV_EVENT, onOutlineNavigation);
      window.removeEventListener(REPEAT_ANCHOR_NAV_EVENT, repeatScrollFromHash);
    };
  }, [provider, editor, documentPath, activePath, isSourceMode]);

  useEffect(() => {
    if (isSourceMode) return;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let landing: LandingHandle | null = null;

    function onNav(e: Event) {
      const detail = (e as CustomEvent<OutlineNavDetail>).detail;
      if (
        !detail ||
        detail.documentPath !== documentPath ||
        detail.mode !== 'wysiwyg' ||
        editor.isDestroyed
      )
        return;
      const trace = { documentPath, mode: 'wysiwyg', index: detail.index };
      const realView = getEditorView(editor);
      if (!realView) {
        emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, { ...trace, outcome: 'no-view' });
        return;
      }
      const scroller = editorScrollContainerOf(realView.dom);
      const outline = editorOutline(realView.state.doc);
      const resolved = {
        ...trace,
        scrollTopBefore: scroller?.scrollTop,
        editorRowCount: outline.rows.length,
        editorRowAt: editorRowIndex(outline, detail),
      };
      const [target] = outlineRowHeadings(realView, [detail]);
      if (!target) {
        emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, { ...resolved, outcome: 'no-target' });
        return;
      }
      const targetTop = () =>
        scroller === null || !scroller.isConnected || !target.isConnected
          ? undefined
          : Math.round(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
      const targetTopBefore = targetTop();
      const scrollHeightBefore = scroller?.scrollHeight;
      landing?.cancel('superseded');
      const started = startHeadingLanding(documentPath, target, scroller, realView.dom, 'outline');
      landing = started.landing;
      const claimed = started.accepted;
      emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, {
        ...resolved,
        outcome: claimed ? 'scrolled' : 'declined',
        resolvedLevel: Number(target.tagName.slice(1)),
        targetTopBefore,
        scrollHeightBefore,
      });
      if (!claimed) return;
      detail.onNavigated?.(realView.dom);
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        emitDiagnosticBreadcrumb(OUTLINE_NAV_SETTLED_BREADCRUMB, {
          documentPath,
          mode: 'wysiwyg',
          index: detail.index,
          scrollTopAfter: scroller?.isConnected === true ? scroller.scrollTop : undefined,
          scrollHeightAfter: scroller?.isConnected === true ? scroller.scrollHeight : undefined,
          targetTopAfter: targetTop(),
          scrollerDetached: scroller !== null && !scroller.isConnected,
          targetDetached: !target.isConnected,
        });
      }, OUTLINE_NAV_SETTLE_MS);
    }
    window.addEventListener(OUTLINE_NAV_EVENT, onNav);
    return () => {
      landing?.cancel('mode-flip');
      window.removeEventListener(OUTLINE_NAV_EVENT, onNav);
      clearTimeout(settleTimer);
    };
  }, [editor, documentPath, isSourceMode]);

  useLayoutEffect(() => {
    const awareness = provider.awareness;
    if (!awareness) return;
    if (documentPath !== activePath) {
      awareness.setLocalState(null);
      return;
    }
    const releaseBrainPresence = systemProvider && retainBrainHumanPresence(systemProvider);
    const user = buildAwarenessUser({ principal, identity });
    let lastActiveAt = Date.now();
    const publishBrainPresence = () => {
      systemProvider?.awareness?.setLocalState({
        user,
        humanPresence: { user, currentDoc: documentPath, lastActiveAt },
      });
    };
    awareness.setLocalState(buildEditorAwarenessState(user, isSourceMode, lastActiveAt));
    publishBrainPresence();
    const activity = createResizeThrottle(() => {
      awareness.setLocalStateField('lastActiveAt', lastActiveAt);
      publishBrainPresence();
    }, EDITOR_ACTIVITY_INTERVAL_MS);
    const unregisterActivityPublisher = registerHumanPresenceActivityPublisher(documentPath, () => {
      lastActiveAt = Date.now();
      if (isSourceMode) publishBrainPresence();
      else activity.request();
    });
    const heartbeat = getAwarenessHeartbeat();
    heartbeat.start();
    if (!isSourceMode) heartbeat.setAwareness(awareness);
    return () => {
      activity.cancel();
      releaseBrainPresence?.();
      unregisterActivityPublisher();
      heartbeat.clearAwareness(awareness);
    };
  }, [provider, systemProvider, documentPath, activePath, identity, principal, isSourceMode]);

  useEffect(() => {
    if (documentPath !== activePath || isSourceMode) return;
    const markActivity = ({ transaction }: { transaction: PMTransaction }) => {
      if (!isLocalUserActivityOrigin(transaction)) return;
      markHumanPresenceActivity(documentPath);
    };
    editor.on('selectionUpdate', markActivity);
    return () => {
      editor.off('selectionUpdate', markActivity);
    };
  }, [editor, documentPath, activePath, isSourceMode]);

  useEffect(() => {
    setEditorSourceMode(editor, isSourceMode);
    return () => {
      setEditorSourceMode(editor, false);
    };
  }, [editor, isSourceMode]);

  useLayoutEffect(() => {
    setEditorSingleFileMode(editor, singleFile);
    return () => setEditorSingleFileMode(editor, false);
  }, [editor, singleFile]);

  return (
    <div
      ref={wrapperRef}
      className="tiptap-editor h-full"
      data-agent-flash-state="idle"
      data-agent-flash-count="0"
      data-agent-flash-position="append"
      data-agent-flash-agent-id=""
    >
      {(access.canEdit || (access.writeHold !== null && access.canComment)) &&
        !isSourceMode &&
        editorPaneOnScreen && (
          <BubbleMenuBar
            editor={editor}
            shortcutEnabled={documentPath === activePath}
            commentOnly={!access.canEdit}
          />
        )}
      {access.canEdit && !isSourceMode && (
        <AskAiSelectionBox
          editor={editor}
          documentPath={documentPath}
          active={documentPath === activePath}
        />
      )}
      {access.canComment && !isSourceMode && (
        <CommentsBoundary>
          <CommentSelectionAffordance
            editor={editor}
            documentPath={documentPath}
            docId={commentDocId}
            shortcutEnabled={documentPath === activePath}
          />
          <CommentAnchorLayer editor={editor} docId={commentDocId} />
          {documentPath === activePath && (
            <CommentMarginRail editor={editor} documentPath={documentPath} docId={commentDocId} />
          )}
        </CommentsBoundary>
      )}
      {access.canEdit && !isSourceMode && <TableCellHandles editor={editor} />}
      <div ref={portalSlotRef} style={{ display: 'contents' }} />
      <EditorDocumentActivityProvider
        active={documentPath === activePath}
        documentPath={documentPath}
      >
        <DocumentEditsContext value={access.canEdit}>
          {createPortal(
            <EditorContent
              key={editorContentRevision}
              editor={editor}
              className="tiptap-editor-portal-content h-full"
            />,
            portalTarget,
          )}
        </DocumentEditsContext>
      </EditorDocumentActivityProvider>
      <SelectionAnnouncer editor={editor} />
      <InteractionLayerView
        /**
         * RawMdxFallback renders inline via `RawMdxFallbackCMView` (precedent #no-hidden-content) and never
         * registers with InteractionLayer.
         */
        store={getInteractionLayer(editor).store}
      />
    </div>
  );
};

declare global {
  interface Window {
    __agentFlashState?: AgentFlashState;
  }
}
