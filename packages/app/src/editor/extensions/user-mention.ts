import type { CommentMentionPerson } from '@inkeep/openknowledge-core/comments-api';
import { UserMention as BaseUserMention } from '@inkeep/openknowledge-core/extensions/user-mention';
import { t } from '@lingui/core/macro';
import { type Editor, Extension } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { subscribeToReturn } from '@/lib/return-refresh';
import { type MentionCorrection, openMentionCorrection } from '../mentions/mention-correction';
import {
  cachedMentionNamingListComplete,
  cachedMentionPeopleFresh,
  currentMentionScope,
  getCachedMentionPerson,
  hasCachedMentionPeople,
  loadMentionNamingList,
  lookupWorkspaceMember,
  mentionNamePending,
  mentionPeopleAvailability,
  mentionPeopleAvailable,
  PENDING_MENTION_NAME,
  subscribeMentionPeopleAvailability,
} from '../mentions/mention-discovery';

const MENTION_CLASS =
  'inline-flex items-baseline gap-1 rounded box-decoration-clone px-1 [unicode-bidi:plaintext] data-[pending=false]:data-[deactivated=false]:inline';
const ACTIVE_CLASS = 'bg-accent text-accent-foreground';
const DEACTIVATED_CLASS = 'bg-muted text-muted-foreground';

export function cachedUserMentionName(userId: string): string {
  return getCachedMentionPerson(userId)?.displayName ?? t`Unknown user`;
}

const CORRECTABLE_CLASSES = [
  'cursor-pointer',
  'hover:underline',
  '[&.ProseMirror-selectednode]:outline-2',
  '[&.ProseMirror-selectednode]:outline-offset-1',
  '[&.ProseMirror-selectednode]:outline-ring',
];

function openSelectedCorrection(editor: Editor): boolean {
  const { selection } = editor.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'userMention')
    return false;
  const dom = editor.view.nodeDOM(selection.from);
  if (!(dom instanceof HTMLElement) || dom.dataset.correctable !== 'true') return false;
  dom.click();
  return true;
}

const UserMentionCorrectionKeys = Extension.create({
  name: 'userMentionCorrectionKeys',
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => openSelectedCorrection(editor),
      Space: ({ editor }) => openSelectedCorrection(editor),
    };
  },
});

export const UserMention = BaseUserMention.extend({
  addExtensions() {
    return [UserMentionCorrectionKeys];
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('span');
      dom.className = `${MENTION_CLASS} ${ACTIVE_CLASS}`;
      dom.contentEditable = 'false';
      dom.dataset.userMention = '';
      let userId = String(node.attrs.userId);
      let disposed = false;
      let revision = 0;
      let loading = false;
      let listed = cachedMentionNamingListComplete();
      let correction: MentionCorrection | null = null;
      const openOnClick = (event: MouseEvent) => {
        if (!editor.isEditable) return;
        event.preventDefault();
        correction = openMentionCorrection({
          editor,
          anchor: dom,
          openedAt: { x: event.clientX, y: event.clientY },
          position: () => (typeof getPos === 'function' ? getPos() : undefined),
        });
      };
      const show = (person: CommentMentionPerson | undefined) => {
        const pending =
          person === undefined &&
          mentionNamePending(mentionPeopleAvailability(), hasCachedMentionPeople(), loading);
        const unknown = person === undefined && !pending;
        const correctable = unknown && listed && editor.isEditable;
        const deactivated = person?.removed === true;
        if (pending) {
          const glyph = document.createElement('span');
          glyph.setAttribute('aria-hidden', 'true');
          glyph.textContent = PENDING_MENTION_NAME;
          const label = document.createElement('span');
          label.className = 'sr-only';
          label.textContent = t`Loading name…`;
          dom.replaceChildren(glyph, label);
        } else if (deactivated) {
          const name = document.createElement('span');
          name.textContent = person.displayName;
          const marker = document.createElement('span');
          marker.className = 'text-xs';
          marker.textContent = t`Deactivated`;
          dom.replaceChildren(name, ' ', marker);
        } else {
          dom.textContent = person?.displayName ?? t`Unknown user`;
        }
        for (const name of ACTIVE_CLASS.split(' ')) dom.classList.toggle(name, !deactivated);
        for (const name of DEACTIVATED_CLASS.split(' ')) dom.classList.toggle(name, deactivated);
        dom.dataset.userId = userId;
        dom.dataset.pending = String(pending);
        dom.dataset.unavailable = String(unknown);
        dom.dataset.correctable = String(correctable);
        dom.dataset.deactivated = String(deactivated);
        dom.classList.toggle('motion-safe:animate-pulse', pending);
        for (const name of CORRECTABLE_CLASSES) dom.classList.toggle(name, correctable);
        if (correctable) {
          dom.setAttribute('role', 'button');
          dom.setAttribute('aria-label', t`Unknown user. Choose who this mention is for`);
        } else {
          dom.removeAttribute('role');
          dom.removeAttribute('aria-label');
        }
        if (correctable) {
          dom.addEventListener('click', openOnClick);
        } else {
          dom.removeEventListener('click', openOnClick);
          correction?.close();
        }
        if (pending) {
          dom.setAttribute('aria-busy', 'true');
          dom.title = t`Loading name…`;
        } else {
          dom.removeAttribute('aria-busy');
          if (correctable) dom.title = t`Choose who this mention is for`;
          else dom.removeAttribute('title');
        }
      };
      const refresh = async (force = false) => {
        const request = ++revision;
        const scope = currentMentionScope();
        const cached = getCachedMentionPerson(userId);
        loading = mentionPeopleAvailable() && (force || !cached || !cachedMentionPeopleFresh());
        show(cached);
        if (!loading) return;
        let person = cached;
        try {
          const named = await loadMentionNamingList();
          if (disposed || request !== revision || scope !== currentMentionScope()) return;
          listed = named?.complete ?? cachedMentionNamingListComplete();
          person =
            named === undefined
              ? cached
              : named.people.find((candidate) => candidate.userId === userId);
          if (person === undefined && !listed) {
            const member = await lookupWorkspaceMember(userId);
            if (disposed || request !== revision || scope !== currentMentionScope()) return;
            if (member === null) listed = true;
            else person = member;
          }
        } catch {
          if (disposed || request !== revision || scope !== currentMentionScope()) return;
          listed = cachedMentionNamingListComplete();
        }
        loading = false;
        show(person);
      };
      void refresh();
      const stopReturns = subscribeToReturn(() => void refresh(true));
      const stopAvailability = subscribeMentionPeopleAvailability(() => void refresh());
      return {
        dom,
        update(next) {
          if (next.type.name !== 'userMention') return false;
          const nextId = String(next.attrs.userId);
          if (nextId !== userId) {
            userId = nextId;
            void refresh();
          }
          return true;
        },
        destroy() {
          disposed = true;
          correction?.close();
          dom.removeEventListener('click', openOnClick);
          stopReturns();
          stopAvailability();
        },
      };
    };
  },
});
