import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { type Editor, Extension, mergeAttributes, Node } from '@tiptap/core';
import Placeholder from '@tiptap/extension-placeholder';
import { history, redo, undo } from '@tiptap/pm/history';
import { keymap } from '@tiptap/pm/keymap';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, type Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ReactRenderer } from '@tiptap/react';
import Suggestion, {
  exitSuggestion,
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from '@tiptap/suggestion';
import { X } from 'lucide-react';
import { fileEntryPathIconToSvgString } from '@/components/file-entry-icon';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { docNameToComposerRelativePath } from '@/lib/brain-paths';
import { normalizeDocNameInput } from '@/lib/doc-paths';
import {
  clearSuggestionSelectableCount,
  createSuggestionPopup,
  destroySuggestionPopup,
  type SuggestionPositionState,
  setSuggestionSelectableCount,
} from '../extensions/suggestion-floating-ui';
import {
  allowOutsideComposition,
  createTriggerMatcher,
  SUGGESTION_TRIGGER_PREFIXES,
  SuggestionCompositionEnd,
} from '../extensions/suggestion-ime';
import { fetchPages, filterPages, type PageItem } from '../extensions/wiki-link-suggestion';
import { MENTION_TRIGGER_CHARS } from '../mentions/mention-trigger-chars';
import { lucideIconToSvgString } from '../registry/lucide-svg';
import { ComposerMentionMenu } from './ComposerMentionMenu';
import {
  ComposerCommand,
  ComposerSlashCommand,
  type SlashCommandsSetting,
} from './composer-slash-command';

export interface MentionItem {
  readonly docName: string;
  readonly title: string;
  readonly path: string;
  readonly kind: 'file' | 'folder';
}

const MAX_MENTION_ITEMS = 8;
const MAX_PINNED_ITEMS = 4;
const EXTENSION_NAME = 'composerMention';

export interface MentionRecency {
  readonly currentDocName: string | null;
  readonly recentPaths: readonly string[];
}

export const EMPTY_MENTION_RECENCY: MentionRecency = { currentDocName: null, recentPaths: [] };

export type MentionPageSource =
  | { readonly kind: 'open-brain' }
  | {
      readonly kind: 'list';
      readonly key: string;
      readonly list: (signal: AbortSignal) => Promise<PageItem[]>;
    }
  | { readonly kind: 'none' };

export const OPEN_BRAIN_PAGES: MentionPageSource = { kind: 'open-brain' };

export const NO_MENTION_PAGES: MentionPageSource = { kind: 'none' };

interface MentionStorage {
  recency: MentionRecency;
  pages: MentionPageSource | null;
  forgetPages: () => void;
}

function mentionStorage(editor: Editor): MentionStorage | undefined {
  return (editor.storage as unknown as Partial<Record<string, MentionStorage>>)[EXTENSION_NAME];
}

function getMentionRecency(editor: Editor): MentionRecency {
  return mentionStorage(editor)?.recency ?? EMPTY_MENTION_RECENCY;
}

export function setMentionRecency(editor: Editor, recency: MentionRecency): void {
  const storage = mentionStorage(editor);
  if (storage !== undefined) storage.recency = recency;
}

function getMentionPages(editor: Editor): MentionPageSource {
  return mentionStorage(editor)?.pages ?? OPEN_BRAIN_PAGES;
}

function pageSourceKey(pages: MentionPageSource): string {
  return pages.kind === 'list' ? `list:${pages.key}` : pages.kind;
}

function holdsMention(doc: PmNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === EXTENSION_NAME) found = true;
    return !found;
  });
  return found;
}

function historyRestoresMention(start: EditorState): boolean {
  for (const step of [undo, redo]) {
    let state = start;
    while (
      step(state, (tr) => {
        state = state.apply(tr);
      })
    ) {
      if (holdsMention(state.doc)) return true;
    }
  }
  return false;
}

function unlinkMentions(view: EditorView): void {
  const { state } = view;
  const found: { pos: number; node: PmNode }[] = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === EXTENSION_NAME) found.push({ pos, node });
  });
  if (found.length === 0) return;
  const tr = state.tr;
  for (const { pos, node } of found.reverse()) {
    const text = String(node.attrs.label || node.attrs.path);
    tr.replaceWith(pos, pos + node.nodeSize, state.schema.text(text));
  }
  view.dispatch(tr);
}

function forgetHistory(view: EditorView): void {
  const { state } = view;
  const withoutHistory = state.plugins.filter((plugin) => !composerHistories.has(plugin));
  view.updateState(
    state.reconfigure({ plugins: withoutHistory }).reconfigure({ plugins: state.plugins }),
  );
}

export function setMentionPages(editor: Editor, pages: MentionPageSource): void {
  const storage = mentionStorage(editor);
  if (storage === undefined) return;
  const previous = storage.pages;
  storage.pages = pages;
  if (previous === null || pageSourceKey(previous) === pageSourceKey(pages)) return;
  storage.forgetPages();
  const view = getEditorView(editor);
  if (view === undefined) return;
  exitSuggestion(view, composerMentionSuggestionKey);
  unlinkMentions(view);
  if (historyRestoresMention(view.state)) forgetHistory(view);
}

function listMentionPages(editor: Editor, signal: AbortSignal): Promise<PageItem[]> {
  const pages = getMentionPages(editor);
  return pages.kind === 'list' ? pages.list(signal) : fetchPages({ includeFolders: true });
}

function rankByRecency(pages: PageItem[], recency: MentionRecency): PageItem[] {
  const current =
    recency.currentDocName === null ? null : normalizeDocNameInput(recency.currentDocName);
  const order = new Map<string, number>();
  for (const [index, path] of recency.recentPaths.entries()) order.set(path, index + 1);
  const pinned: { page: PageItem; order: number }[] = [];
  for (const page of pages) {
    if (current !== null && page.docName === current) {
      pinned.push({ page, order: 0 });
      continue;
    }
    const position = order.get(pageItemToPath(page));
    if (position !== undefined) pinned.push({ page, order: position });
  }
  pinned.sort((a, b) => a.order - b.order);
  const kept = pinned.slice(0, MAX_PINNED_ITEMS).map((entry) => entry.page);
  const keptSet = new Set(kept);
  return [
    ...kept,
    ...filterPages(
      pages.filter((page) => !keptSet.has(page)),
      '',
    ),
  ];
}

export const composerMentionSuggestionKey = new PluginKey('composerMentionSuggestion');

export function pageItemToPath(item: PageItem): string {
  if (item.kind === 'asset') return item.docName.replace(/^\//, '');
  if (item.kind === 'folder') return item.docName;
  return docNameToComposerRelativePath(item.docName, item.docExt);
}

const ComposerDoc = Node.create({ name: 'doc', topNode: true, content: 'paragraph+' });

const ComposerParagraph = Node.create({
  name: 'paragraph',
  group: 'block',
  content: 'inline*',
  parseHTML() {
    return [{ tag: 'p' }];
  },
  renderHTML() {
    return ['p', 0];
  },
});

const ComposerText = Node.create({ name: 'text', group: 'inline' });

const ComposerHardBreak = Node.create({
  name: 'hardBreak',
  group: 'inline',
  inline: true,
  selectable: false,
  parseHTML() {
    return [{ tag: 'br' }];
  },
  renderHTML() {
    return ['br'];
  },
  addKeyboardShortcuts() {
    return {
      'Shift-Enter': () => this.editor.commands.insertContent({ type: 'hardBreak' }),
    };
  },
});

// precedent #project-scope-as-one-unit app-wide: each composer's own undo history plugin, known by identity so a change of page source resets only that plugin's state
const composerHistories = new WeakSet<Plugin>();

const ComposerHistory = Extension.create({
  name: 'composerHistory',
  addProseMirrorPlugins() {
    const undoHistory = history();
    composerHistories.add(undoHistory);
    return [undoHistory, keymap({ 'Mod-z': undo, 'Mod-y': redo, 'Shift-Mod-z': redo })];
  },
});

const ComposerMention = Node.create({
  name: EXTENSION_NAME,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      path: { default: '' },
      label: { default: '' },
      mentionKind: { default: 'file' as const },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-composer-mention]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const label = String(node.attrs.label || node.attrs.path);
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-composer-mention': String(node.attrs.path ?? ''),
        class: 'composer-mention-chip',
      }),
      `@${label}`,
    ];
  },

  renderText({ node }) {
    return `@${node.attrs.path}`;
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const path = String(node.attrs.path ?? '');
      const fullLabel = String(node.attrs.label || node.attrs.path);

      const dom = document.createElement('span');
      dom.className = 'composer-mention-chip group/mention';
      dom.setAttribute('data-composer-mention', path);
      dom.title = fullLabel;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'composer-mention-icon';
      remove.setAttribute('aria-label', t`Remove ${fullLabel} from context`);

      const fileIcon = document.createElement('span');
      fileIcon.className = 'composer-mention-glyph composer-mention-glyph-icon';
      fileIcon.setAttribute('aria-hidden', 'true');
      fileIcon.innerHTML = fileEntryPathIconToSvgString(path);
      remove.appendChild(fileIcon);

      const xIcon = document.createElement('span');
      xIcon.className = 'composer-mention-glyph composer-mention-glyph-x';
      xIcon.setAttribute('aria-hidden', 'true');
      xIcon.innerHTML = lucideIconToSvgString(X);
      remove.appendChild(xIcon);

      remove.addEventListener('mousedown', (event) => event.preventDefault());
      remove.addEventListener('click', (event) => {
        event.preventDefault();
        const pos = typeof getPos === 'function' ? getPos() : null;
        if (pos == null) return;
        editor
          .chain()
          .focus()
          .deleteRange({ from: pos, to: pos + node.nodeSize })
          .run();
      });
      dom.appendChild(remove);

      const label = document.createElement('span');
      label.className = 'composer-mention-label';
      label.textContent = fullLabel;
      dom.appendChild(label);

      return { dom };
    };
  },

  addStorage() {
    return {
      recency: EMPTY_MENTION_RECENCY,
      pages: null,
      forgetPages: () => {},
    };
  },
  addProseMirrorPlugins() {
    return [configureComposerMentionSuggestion(this.editor)];
  },
});

export function composerMentionExtensions(options?: {
  placeholder?: string;
  slashCommands?: SlashCommandsSetting;
}) {
  return [
    ComposerDoc,
    ComposerParagraph,
    ComposerText,
    ComposerHardBreak,
    ComposerHistory,
    ComposerMention,
    ComposerCommand,
    SuggestionCompositionEnd,
    ...(options?.slashCommands !== undefined
      ? [ComposerSlashCommand.configure({ commands: options.slashCommands })]
      : []),
    ...(options?.placeholder
      ? [
          Placeholder.configure({
            placeholder: options.placeholder,
            showOnlyWhenEditable: false,
          }),
        ]
      : []),
  ];
}

export interface MentionCorpusSnapshot {
  readonly loaded: boolean;
  readonly error: boolean;
}

export function createMentionCorpus(
  fetch: (signal: AbortSignal) => Promise<PageItem[]> = () => fetchPages({ includeFolders: true }),
) {
  let cachedPages: PageItem[] = [];
  let pagesLoaded = false;
  let pending: { readonly promise: Promise<PageItem[]>; readonly stop: AbortController } | null =
    null;
  let fetchError = false;
  let generation = 0;

  return {
    snapshot(): MentionCorpusSnapshot {
      return { loaded: pagesLoaded, error: fetchError };
    },

    async getItems(
      query: string,
      recency: MentionRecency = EMPTY_MENTION_RECENCY,
    ): Promise<MentionItem[]> {
      if (!pagesLoaded) {
        const started = generation;
        if (pending === null) {
          const stop = new AbortController();
          pending = { promise: fetch(stop.signal), stop };
        }
        try {
          const pages = await pending.promise;
          if (started !== generation) return [];
          cachedPages = pages;
          pagesLoaded = true;
          fetchError = false;
        } catch (err) {
          if (started !== generation) return [];
          console.error('[composer-mention] failed to fetch pages', err);
          cachedPages = [];
          fetchError = true;
        } finally {
          if (started === generation) pending = null;
        }
      }
      const ordered = (
        query === '' ? rankByRecency(cachedPages, recency) : filterPages(cachedPages, query)
      ).slice(0, MAX_MENTION_ITEMS);
      return ordered
        .map((page) => ({
          docName: page.docName,
          title: page.title,
          path: pageItemToPath(page),
          kind: page.kind === 'folder' ? ('folder' as const) : ('file' as const),
        }))
        .filter((item) => item.path !== '');
    },

    reset() {
      generation += 1;
      pending?.stop.abort();
      pending = null;
      cachedPages = [];
      pagesLoaded = false;
      fetchError = false;
    },
  };
}

function configureComposerMentionSuggestion(editor: Editor) {
  const corpus = createMentionCorpus((signal) => listMentionPages(editor, signal));
  const storage = mentionStorage(editor);
  if (storage !== undefined) storage.forgetPages = () => corpus.reset();
  editor.on('destroy', () => corpus.reset());

  return Suggestion<MentionItem>({
    editor,
    pluginKey: composerMentionSuggestionKey,
    char: '@',
    allowedPrefixes: [...SUGGESTION_TRIGGER_PREFIXES],
    findSuggestionMatch: createTriggerMatcher(MENTION_TRIGGER_CHARS),
    allow: (props) => getMentionPages(editor).kind !== 'none' && allowOutsideComposition(props),

    items: ({ query }) => corpus.getItems(query, getMentionRecency(editor)),

    command: ({ editor, range, props: item }) => {
      try {
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertContent([
            {
              type: 'composerMention',
              attrs: { path: item.path, label: item.title, mentionKind: item.kind },
            },
            { type: 'text', text: ' ' },
          ])
          .run();
      } catch (err) {
        console.error('[composer-mention] insert failed', { item, range }, err);
      }
    },

    render: () => {
      let renderer: ReactRenderer<typeof ComposerMentionMenu> | null = null;
      let currentProps: SuggestionProps<MentionItem> | null = null;
      let selectedIndex = 0;
      const posState: SuggestionPositionState = { popup: null, stopAutoUpdate: null };
      let doPosition: (() => void) | null = null;
      let reveal: (() => void) | null = null;
      let publishedView: object | null = null;

      const onSelect = (item: MentionItem) => {
        currentProps?.command(item);
      };

      const publishSelectableCount = (props: SuggestionProps<MentionItem>) => {
        publishedView = props.editor.view;
        setSuggestionSelectableCount(publishedView, (props.items ?? []).length);
      };

      const computeMenuProps = (props: SuggestionProps<MentionItem>) => {
        const items = props.items ?? [];
        const { loaded, error } = corpus.snapshot();
        return {
          items,
          query: props.query ?? '',
          selectedIndex,
          onSelect,
          loading: !loaded && !error,
          error,
          hasMore: items.length >= MAX_MENTION_ITEMS,
        };
      };

      const rerender = () => {
        if (!renderer || !currentProps) return;
        renderer.updateProps(computeMenuProps(currentProps));
      };

      return {
        onBeforeStart(props: SuggestionProps<MentionItem>) {
          currentProps = props;
          selectedIndex = 0;
          publishSelectableCount(props);
          const result = createSuggestionPopup(() => currentProps, 'composer-mention');
          posState.popup = result.popup;
          doPosition = result.doPosition;
          reveal = result.reveal;
          renderer = new ReactRenderer(ComposerMentionMenu, {
            props: computeMenuProps(props),
            editor: props.editor,
          });
          result.popup.appendChild(renderer.element);
          posState.stopAutoUpdate = result.startAutoUpdate();
        },

        onStart(props: SuggestionProps<MentionItem>) {
          currentProps = props;
          selectedIndex = 0;
          publishSelectableCount(props);
          rerender();
          reveal?.();
        },

        onUpdate(props: SuggestionProps<MentionItem>) {
          currentProps = props;
          selectedIndex = Math.min(selectedIndex, Math.max(0, props.items.length - 1));
          publishSelectableCount(props);
          rerender();
          doPosition?.();
        },

        onKeyDown({ event }: SuggestionKeyDownProps) {
          if (!currentProps) return false;
          const items = currentProps.items;
          if (event.key === 'ArrowDown') {
            if (items.length === 0) return false;
            selectedIndex = (selectedIndex + 1) % items.length;
            rerender();
            return true;
          }
          if (event.key === 'ArrowUp') {
            if (items.length === 0) return false;
            selectedIndex = (selectedIndex - 1 + items.length) % items.length;
            rerender();
            return true;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            const item = items[selectedIndex];
            if (!item) return false;
            currentProps.command(item);
            return true;
          }
          return false;
        },

        onExit() {
          destroySuggestionPopup(posState);
          doPosition = null;
          reveal = null;
          renderer?.destroy();
          renderer = null;
          currentProps = null;
          selectedIndex = 0;
          if (publishedView !== null) {
            clearSuggestionSelectableCount(publishedView);
            publishedView = null;
          }
          corpus.reset();
        },
      };
    },
  });
}

export type ComposerAttachmentPart = Extract<AttachmentPart, { kind: 'project-file' | 'folder' }>;

export function serializeComposerContent(editor: Editor): {
  instruction: string;
  mentions: string[];
  attachments: ComposerAttachmentPart[];
} {
  const mentions: string[] = [];
  const attachments: ComposerAttachmentPart[] = [];
  const seen = new Set<string>();
  const lines: string[] = [];

  editor.state.doc.forEach((block) => {
    let line = '';
    block.forEach((inline) => {
      if (inline.type.name === 'composerMention') {
        const path = String(inline.attrs.path ?? '');
        if (path !== '') {
          line += `@${path}`;
          if (!seen.has(path)) {
            seen.add(path);
            mentions.push(path);
            const label = String(inline.attrs.label ?? '');
            const kind =
              inline.attrs.mentionKind === 'folder'
                ? ('folder' as const)
                : ('project-file' as const);
            attachments.push({ kind, path, name: label !== '' ? label : path });
          }
        }
      } else if (inline.type.name === 'composerCommand') {
        line += `/${String(inline.attrs.name ?? '')}`;
      } else if (inline.isText) {
        line += inline.text ?? '';
      } else if (inline.type.name === 'hardBreak') {
        line += '\n';
      }
    });
    lines.push(line);
  });

  return { instruction: lines.join('\n').trim(), mentions, attachments };
}

export function isComposerEmpty(editor: Editor): boolean {
  const { instruction, mentions } = serializeComposerContent(editor);
  return instruction === '' && mentions.length === 0;
}
