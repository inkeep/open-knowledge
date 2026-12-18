import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import type { CommentMention, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import Placeholder from '@tiptap/extension-placeholder';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { FileText, Smile } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { FrimousseEmojiPicker } from '@/components/emoji-picker';
import { focusComposerInputOnCardPointer } from '@/components/focus-composer-on-card-pointer';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { insertEmojiAtCaret } from '@/editor/components/EmojiInsertPopover';
import { readResource, useResourceQuery } from '@/lib/data/resource';
import {
  knownMentionCandidates,
  mentionPeople,
  needsWorkspaceCandidates,
  workspaceMentionIds,
} from '@/lib/data/resources/mention-people';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';
import type { PageItem } from '../editor/extensions/wiki-link-suggestion';
import {
  currentMentionScope,
  filterMentionSuggestions,
  getCachedMentionPages,
  loadMentionPages,
  type MentionSuggestion,
} from '../editor/mentions/mention-discovery';
import { subscribePageListCache } from '../editor/page-list-cache';
import { commentAudience } from './comment-audience';
import {
  commentContentFromClipboardHtml,
  commentContentFromPlainText,
} from './comment-clipboard-paste';
import {
  CommentAgentMark,
  CommentFileMark,
  CommentPersonMark,
  commentDraftFromEditor,
  commentMarkdownExtensions,
  commentMentionKey,
  contentFromCommentDraft,
} from './comment-rich-text';
import type { MentionableAgent } from './use-mentionable-agents';

type CommentSuggestion = MentionSuggestion | { kind: 'agent'; agent: MentionableAgent };

const NO_AGENTS: readonly MentionableAgent[] = [];

function suggestionKey(suggestion: CommentSuggestion): string {
  if (suggestion.kind === 'agent') return `agent:${suggestion.agent.id}`;
  if (suggestion.kind === 'person') return `person:${suggestion.candidate.userId}`;
  return `file:${suggestion.page.documentPath}`;
}

interface MentionDraft {
  readonly body: string;
  readonly mentions: readonly CommentMention[];
}

export interface CommentMentionInputHandle {
  focus(): void;
  focusEnd(): void;
  insertEmoji(emoji: string): void;
}

function inputHandle(editor: Editor | null): CommentMentionInputHandle {
  return {
    focus: () => editor?.commands.focus(),
    focusEnd: () => editor?.chain().focus('end').run(),
    insertEmoji: (emoji) => {
      if (editor) insertEmojiAtCaret(editor, emoji);
    },
  };
}

type CommentMentionInputLayout =
  | { variant?: 'standalone' | 'bare'; actions?: never }
  | { variant: 'reply'; actions: ReactNode };

const MENTION_POPUP_GAP_PX = 4;

interface MentionQuery {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function queryAt(body: string, caret: number): MentionQuery | null {
  const before = body.slice(0, caret);
  const match = /(?:^|\s)@([\p{L}\p{N}._/-]*)$/u.exec(before);
  if (!match) return null;
  const start = caret - match[1].length - 1;
  return { start, end: caret, query: match[1].toLocaleLowerCase() };
}

function documentPages(items: readonly PageItem[]): PageItem[] {
  return items.filter((item) => item.kind === undefined || item.kind === 'page');
}

function commentMentionNames() {
  const candidates = knownMentionCandidates(
    readResource(mentionPeople),
    readResource(workspaceMentionIds),
  );
  return new Map(candidates.map(({ userId, displayName }) => [userId, displayName]));
}

function retainUneditedMentions(previous: MentionDraft, next: MentionDraft): CommentMention[] {
  const retained = next.mentions.filter((mention) => {
    const matching = previous.mentions.filter(
      (item) => commentMentionKey(item) === commentMentionKey(mention),
    );
    return (
      matching.length === 0 ||
      matching.some(
        (item) =>
          previous.body.slice(item.start, item.end) === next.body.slice(mention.start, mention.end),
      )
    );
  });
  let prefix = 0;
  while (
    prefix < previous.body.length &&
    prefix < next.body.length &&
    previous.body[prefix] === next.body[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < previous.body.length - prefix &&
    suffix < next.body.length - prefix &&
    previous.body[previous.body.length - suffix - 1] === next.body[next.body.length - suffix - 1]
  )
    suffix += 1;
  const oldEnd = previous.body.length - suffix;
  const delta = next.body.length - previous.body.length;
  for (const mention of previous.mentions) {
    const rebased =
      mention.end <= prefix
        ? mention
        : mention.start >= oldEnd
          ? { ...mention, start: mention.start + delta, end: mention.end + delta }
          : null;
    if (rebased && !retained.some((item) => item.start < rebased.end && item.end > rebased.start))
      retained.push(rebased);
  }
  return retained.sort((a, b) => a.start - b.start);
}

export function isCommentComposerPopup(target: Node, container: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const owner = target
    .closest('[data-comment-composer-popup]')
    ?.getAttribute('data-comment-composer-popup');
  return (
    owner !== undefined &&
    owner !== null &&
    [...container.querySelectorAll('[data-comment-composer-popup-owner]')].some(
      (trigger) => trigger.getAttribute('data-comment-composer-popup-owner') === owner,
    )
  );
}

export function CommentEmojiButton({
  inputRef,
}: {
  inputRef: RefObject<CommentMentionInputHandle | null>;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const focusAfterEmoji = useRef(false);
  const popupOwner = useId();
  return (
    <Popover
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next && eventDetails.reason === 'escape-key') focusAfterEmoji.current = true;
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={t`Emoji`}
            data-comment-composer-popup-owner={popupOwner}
            onPointerDown={(event) => event.preventDefault()}
          />
        }
      >
        <Smile className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        className="w-auto p-0"
        positionerClassName="z-[70]"
        align="end"
        aria-label={t`Emoji picker`}
        data-comment-composer-popup={popupOwner}
        onClick={(event) => event.stopPropagation()}
        finalFocus={() => {
          const backToComment = focusAfterEmoji.current;
          focusAfterEmoji.current = false;
          if (!backToComment) return true;
          inputRef.current?.focus();
          return false;
        }}
      >
        <FrimousseEmojiPicker
          onSelect={(emoji) => {
            focusAfterEmoji.current = true;
            inputRef.current?.insertEmoji(emoji);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export function CommentMentionInput({
  value,
  mentions,
  onChange,
  onSubmit,
  onAltEnter,
  onEscape,
  disabled = false,
  audience = 'shared',
  agents = NO_AGENTS,
  ariaLabel,
  placeholder,
  className,
  inputRef,
  focusOnMount,
  minHeight = 36,
  variant = 'standalone',
  actions,
}: CommentMentionInputLayout & {
  value: string;
  mentions: readonly CommentMention[];
  onChange: (draft: MentionDraft) => void;
  onSubmit: () => void;
  onAltEnter?: () => void;
  onEscape?: () => void;
  disabled?: boolean;
  audience?: CommentThread['visibility'];
  agents?: readonly MentionableAgent[];
  ariaLabel: string;
  placeholder: string;
  className?: string;
  inputRef?: Ref<CommentMentionInputHandle>;
  focusOnMount?: 'start' | 'end';
  minHeight?: number;
}) {
  const { t } = useLingui();
  const allowMentions = audience === 'shared';
  const mentionAgentLabel = (agentName: string) => t`Mention your agent ${agentName}`;
  const latestDraft = useRef<MentionDraft>({ body: value, mentions });
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onAltEnterRef = useRef(onAltEnter);
  const onEscapeRef = useRef(onEscape);
  const choosing = useRef(false);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const queryRef = useRef<MentionQuery | null>(null);
  const matchesRef = useRef<CommentSuggestion[]>([]);
  const selectedRef = useRef(0);
  const chooseRef = useRef<(suggestion: CommentSuggestion) => void>(() => {});
  const updateQueryRef = useRef<(editor: NonNullable<ReturnType<typeof useEditor>>) => void>(
    () => {},
  );
  const people = useResourceQuery(mentionPeople, { enabled: allowMentions });
  const needsWorkspace = allowMentions && needsWorkspaceCandidates(people.data);
  const workspace = useResourceQuery(workspaceMentionIds, { enabled: needsWorkspace });
  const listId = useId();
  const scope = currentMentionScope();
  const [files, setFiles] = useState<readonly PageItem[] | null>(null);
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [privateHint, setPrivateHint] = useState(false);
  const [selected, setSelected] = useState(0);
  const portalSlotRef = useRef<HTMLDivElement | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const slot = portalSlotRef.current;
    if (!slot) return;
    const target = document.createElement('div');
    slot.appendChild(target);
    setPortalTarget(target);
    return () => target.remove();
  }, []);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
    onAltEnterRef.current = onAltEnter;
    onEscapeRef.current = onEscape;
  }, [onChange, onEscape, onSubmit, onAltEnter]);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...commentMarkdownExtensions,
      Placeholder.configure({ placeholder }),
      CommentFileMark,
      CommentPersonMark,
      CommentAgentMark,
    ],
    content: contentFromCommentDraft({ body: value, mentions }),
    editable: !disabled,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': ariaLabel,
        'aria-multiline': 'true',
        class: cn(
          'composer-prosemirror comment-mention-prosemirror w-full rounded-lg px-2.5 py-2 text-sm text-foreground outline-none focus-visible:outline-hidden',
          variant === 'reply' ? 'border-0 bg-transparent py-1.5' : 'bg-transparent',
          variant === 'bare' && 'px-3! pt-0',
          className,
          variant !== 'reply' && 'border-0 focus-visible:ring-0',
        ),
        style: `min-height: ${minHeight}px; max-height: 10rem; overflow-y: auto`,
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing) return true;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          onSubmitRef.current();
          return true;
        }
        const altEnter = onAltEnterRef.current;
        if (event.key === 'Enter' && event.altKey && altEnter !== undefined) {
          altEnter();
          return true;
        }
        if (event.key === 'Escape') {
          if (queryRef.current !== null) setQuery(null);
          else onEscapeRef.current?.();
          return true;
        }
        if (queryRef.current !== null && matchesRef.current.length > 0) {
          if (event.key === 'ArrowDown') {
            setSelected((current) => (current + 1) % matchesRef.current.length);
            return true;
          }
          if (event.key === 'ArrowUp') {
            setSelected(
              (current) => (current - 1 + matchesRef.current.length) % matchesRef.current.length,
            );
            return true;
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            chooseRef.current(matchesRef.current[selectedRef.current] ?? matchesRef.current[0]);
            return true;
          }
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          const { $from } = view.state.selection;
          for (let depth = $from.depth; depth > 0; depth -= 1) {
            if (['codeBlock', 'listItem', 'blockquote'].includes($from.node(depth).type.name))
              return false;
          }
          onSubmitRef.current();
          return true;
        }
        return false;
      },
      handlePaste: (_, event) => {
        const names = allowMentions ? commentMentionNames() : null;
        const rich =
          commentContentFromClipboardHtml(event.clipboardData?.getData('text/html') ?? '', names) ??
          commentContentFromPlainText(event.clipboardData?.getData('text/plain') ?? '', names);
        if (rich) {
          event.preventDefault();
          choosing.current = true;
          editorRef.current?.commands.insertContent(rich);
          return true;
        }
        const pasted = event.clipboardData?.getData('text/plain');
        if (pasted === undefined) return false;
        event.preventDefault();
        if (/^[ \t]+$/.test(pasted)) {
          editorRef.current?.commands.insertContent({ type: 'text', text: pasted });
          return true;
        }
        const pastedContent = contentFromCommentDraft({ body: pasted, mentions: [] });
        const first = pastedContent.content?.[0]?.content?.[0];
        const link = first?.marks?.find((mark) => mark.type === 'link');
        if (!editorRef.current?.state.selection.empty && first?.text === pasted.trim() && link) {
          editorRef.current
            ?.chain()
            .setLink({ href: String(link.attrs?.href) })
            .run();
        } else {
          const blocks = pastedContent.content ?? [];
          if (blocks.length === 1 && blocks[0].type === 'paragraph') {
            const inline = [...(blocks[0].content ?? [])];
            if (!pasted.includes('\n')) {
              const visible = inline.map((node) => node.text ?? '').join('');
              const leading = (pasted.match(/^[ \t]*/) ?? [''])[0];
              const trailing = (pasted.match(/[ \t]*$/) ?? [''])[0];
              const before = leading.slice((visible.match(/^[ \t]*/) ?? [''])[0].length);
              const after = trailing.slice((visible.match(/[ \t]*$/) ?? [''])[0].length);
              if (before) inline.unshift({ type: 'text', text: before });
              if (after) inline.push({ type: 'text', text: after });
            }
            editorRef.current?.commands.insertContent(inline);
          } else editorRef.current?.commands.insertContent(blocks);
        }
        return true;
      },
    },
    onUpdate: ({ editor: updated }) => {
      const next = commentDraftFromEditor(updated);
      const previous = latestDraft.current;
      const rebased = choosing.current ? next.mentions : retainUneditedMentions(previous, next);
      choosing.current = false;
      if (
        next.body === previous.body &&
        JSON.stringify(rebased) === JSON.stringify(previous.mentions)
      )
        return;
      if (JSON.stringify(next.mentions) !== JSON.stringify(rebased)) {
        const position = updated.state.selection.from;
        updated.commands.setContent(contentFromCommentDraft({ ...next, mentions: rebased }), {
          emitUpdate: false,
        });
        updated.commands.setTextSelection(Math.min(position, updated.state.doc.content.size));
      }
      latestDraft.current = { body: next.body, mentions: rebased };
      onChangeRef.current(latestDraft.current);
      updateQueryRef.current(updated);
    },
    onSelectionUpdate: ({ editor: updated }) => {
      updateQueryRef.current(updated);
    },
  });
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  useImperativeHandle(inputRef, () => inputHandle(editor), [editor]);

  const anchorStart = query?.start;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!editor || !popup || !root || anchorStart === undefined) return;
    const { view } = editor;
    const { node } = view.domAtPos(anchorStart);
    const reference = {
      getBoundingClientRect: () => {
        try {
          const at = view.coordsAtPos(anchorStart);
          return new DOMRect(at.left, at.top, at.right - at.left, at.bottom - at.top);
        } catch {
          return new DOMRect();
        }
      },
      contextElement: node instanceof Element ? node : (node.parentElement ?? view.dom),
    };
    const update = () => {
      void computePosition(reference, popup, {
        placement: 'bottom-start',
        strategy: 'absolute',
        middleware: [offset(MENTION_POPUP_GAP_PX), flip(), shift({ boundary: root })],
      }).then(({ x, y }) => {
        if (!popup.isConnected) return;
        popup.style.left = `${x}px`;
        popup.style.top = `${y}px`;
      });
    };
    return autoUpdate(reference, popup, update);
  }, [editor, popup, anchorStart]);

  useEffect(() => {
    if (query === null) return;
    popup?.querySelectorAll('[role="option"]').item(selected)?.scrollIntoView({ block: 'nearest' });
  }, [popup, query, selected]);

  useEffect(() => {
    if (!editor) return;
    const incoming = { body: value, mentions };
    if (JSON.stringify(incoming) === JSON.stringify(latestDraft.current)) return;
    latestDraft.current = incoming;
    editor.commands.setContent(contentFromCommentDraft(incoming), { emitUpdate: false });
  }, [editor, mentions, value]);

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    if (!editor || !focusOnMount) return;
    editor.commands.focus(focusOnMount);
  }, [editor, focusOnMount]);

  const choosingMention = query !== null;
  useEffect(() => {
    setFiles(null);
    if (!choosingMention) return;
    let active = true;
    const unsubscribe = subscribePageListCache(() => {
      const cached = getCachedMentionPages();
      if (active && cached !== null) setFiles(documentPages(cached));
    });
    if (getCachedMentionPages() === null)
      void loadMentionPages().then(
        (items) => {
          if (active && scope === currentMentionScope() && getCachedMentionPages() === null)
            setFiles(documentPages(items));
        },
        () => {
          if (active && getCachedMentionPages() === null) setFiles([]);
        },
      );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [choosingMention, scope]);

  const matches: CommentSuggestion[] =
    query === null
      ? []
      : [
          ...agents
            .filter((agent) =>
              `${agent.name} ${agent.id}`.toLocaleLowerCase().includes(query.query),
            )
            .map((agent): CommentSuggestion => ({ kind: 'agent', agent })),
          ...filterMentionSuggestions(
            files === null ? [] : [...files],
            allowMentions ? knownMentionCandidates(people.data, workspace.data) : [],
            query.query,
          ),
        ];
  const failedQuery = people.isError
    ? people
    : needsWorkspace && workspace.isError
      ? workspace
      : null;
  const peopleNotice =
    allowMentions &&
    (failedQuery !== null || people.isLoading || (needsWorkspace && workspace.isLoading));
  useEffect(() => {
    queryRef.current = query;
    matchesRef.current = matches;
    selectedRef.current = selected;
  }, [matches, query, selected]);

  useEffect(() => {
    const dom = editor?.view.dom;
    if (!dom) return;
    if (query !== null && matches.length > 0) {
      dom.setAttribute('aria-controls', listId);
      dom.setAttribute(
        'aria-activedescendant',
        `${listId}-${Math.min(selected, matches.length - 1)}`,
      );
    } else {
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    }
  }, [editor, listId, matches.length, query, selected]);

  const updateQuery = (current: NonNullable<ReturnType<typeof useEditor>>) => {
    const { $from, empty } = current.state.selection;
    const literal = current.isActive('code') || current.isActive('codeBlock');
    const text = $from.parent.textBetween(0, $from.parentOffset, '\n', '\n');
    const local = empty && !literal ? queryAt(text, text.length) : null;
    const atQuery = local ? { ...local, start: $from.start() + local.start, end: $from.pos } : null;
    setPrivateHint(audience === 'private' && atQuery !== null);
    const insideMention = $from.marks().some((mark) => mark.type.name.startsWith('comment'));
    setQuery(!insideMention ? atQuery : null);
    setSelected(0);
  };

  const choose = (suggestion: CommentSuggestion) => {
    if (query === null || !editor) return;
    const label =
      suggestion.kind === 'agent'
        ? suggestion.agent.name
        : suggestion.kind === 'person'
          ? suggestion.candidate.displayName
          : suggestion.page.title;
    choosing.current = true;
    editor
      .chain()
      .focus()
      .insertContentAt(
        { from: query.start, to: query.end },
        {
          type: 'text',
          text: label,
          marks: [
            ...editor.state.selection.$from
              .marks()
              .filter((mark) => !mark.type.name.startsWith('comment'))
              .map((mark) => mark.toJSON()),
            suggestion.kind === 'agent'
              ? { type: 'commentAgent', attrs: { agentId: suggestion.agent.id } }
              : suggestion.kind === 'person'
                ? { type: 'commentPerson', attrs: { userId: suggestion.candidate.userId } }
                : { type: 'commentFile', attrs: { target: suggestion.page.documentPath } },
          ],
        },
      )
      .run();
    setQuery(null);
  };
  useEffect(() => {
    updateQueryRef.current = updateQuery;
    chooseRef.current = choose;
  });

  useEffect(() => {
    if (audience !== 'shared' && editor) updateQueryRef.current(editor);
    else setPrivateHint(false);
  }, [audience, editor]);

  const closeSuggestionsOnEscape = (event: ReactKeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    setQuery(null);
    editor?.commands.focus();
  };

  const field = (
    <>
      <div ref={portalSlotRef} className="min-w-0" />
      {portalTarget && createPortal(<EditorContent editor={editor} />, portalTarget)}
      {query !== null && (matches.length > 0 || peopleNotice) && (
        <div
          ref={setPopup}
          data-comment-mention-popup=""
          className="absolute z-[70] w-72 max-w-full rounded-md border bg-popover p-1 shadow-md"
        >
          {peopleNotice && (
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <p role="status" className="text-xs text-muted-foreground">
                {failedQuery ? t`Unable to load mentions` : t`Loading...`}
              </p>
              {failedQuery && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onPointerDown={(event) => event.preventDefault()}
                  onKeyDown={closeSuggestionsOnEscape}
                  onClick={() => void failedQuery.refetch()}
                >
                  {t`Retry`}
                </Button>
              )}
            </div>
          )}
          {matches.length > 0 && (
            <div
              id={listId}
              role="listbox"
              aria-label={ariaLabel}
              className="subtle-scrollbar max-h-52 overflow-auto overscroll-contain"
              onKeyDown={closeSuggestionsOnEscape}
            >
              {matches.map((suggestion, index) => (
                <Button
                  key={suggestionKey(suggestion)}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === selected}
                  data-selected={index === selected}
                  type="button"
                  variant={index === selected ? 'secondary' : 'ghost'}
                  size="sm"
                  className={cn(
                    'h-auto w-full justify-start px-2 py-1 text-start',
                    LIST_ITEM_HIGHLIGHT_CLASSES,
                  )}
                  aria-label={
                    suggestion.kind === 'agent'
                      ? mentionAgentLabel(suggestion.agent.name)
                      : suggestion.kind === 'person'
                        ? t`Mention ${suggestion.candidate.displayName}`
                        : t`Mention ${`${suggestion.page.title} (${suggestion.page.documentPath})`}`
                  }
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(suggestion)}
                >
                  {suggestion.kind === 'file' && (
                    <FileText className="me-2 size-3.5 shrink-0" aria-hidden="true" />
                  )}
                  {suggestion.kind === 'agent' && (
                    <RegisteredAgentIcon
                      agentId={suggestion.agent.id}
                      iconUrl={suggestion.agent.iconUrl}
                      className="me-2 size-3.5 shrink-0"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    <span className="block truncate">
                      {suggestion.kind === 'agent'
                        ? suggestion.agent.name
                        : suggestion.kind === 'person'
                          ? suggestion.candidate.displayName
                          : suggestion.page.title}
                    </span>
                    {suggestion.kind === 'agent' && (
                      <span className="block truncate text-xs text-muted-foreground">
                        <Trans>Your agent</Trans>
                      </span>
                    )}
                    {suggestion.kind === 'person' &&
                      hasDistinctPersonDetail(
                        suggestion.candidate.displayName,
                        suggestion.candidate.email,
                      ) && (
                        <span className="block truncate text-xs text-muted-foreground">
                          {suggestion.candidate.email}
                        </span>
                      )}
                    {suggestion.kind === 'file' && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {suggestion.page.documentPath}
                      </span>
                    )}
                  </span>
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
      {variant === 'reply' && (
        <div className="flex items-center justify-end gap-0.5 px-1 pb-1">{actions}</div>
      )}
    </>
  );

  return (
    <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- pointer clicks only delegate focus to the comment's editable; keyboard users focus it directly with Tab.
      ref={rootRef}
      data-comment-composer=""
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || popup?.contains(next) || editor?.view.dom.contains(next))
          return;
        setQuery(null);
      }}
      onMouseDown={(event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('[data-comment-mention-popup]')) {
          if (!target.closest('[role="listbox"]')) event.preventDefault();
          return;
        }
        focusComposerInputOnCardPointer(event, { current: inputHandle(editor) });
      }}
      className={cn(
        'relative min-w-0',
        variant === 'reply' &&
          'flex flex-col rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30',
      )}
    >
      {variant !== 'standalone' ? (
        field
      ) : (
        <div className="rounded-md border border-input bg-transparent focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/50">
          {field}
        </div>
      )}
      {privateHint && commentAudience().canChoose && (
        <p
          role="status"
          className={cn(
            'mt-1 text-xs text-muted-foreground',
            variant === 'reply' && 'px-2.5 pb-2',
            variant === 'bare' && 'px-3',
          )}
        >
          <Trans>
            Only you can see this comment. People can only be mentioned in comments visible to
            Everyone.
          </Trans>
        </p>
      )}
    </div>
  );
}
