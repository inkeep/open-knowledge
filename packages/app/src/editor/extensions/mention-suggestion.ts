import { buildRelativeMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { type Editor, Extension, type JSONContent } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { PluginKey } from '@tiptap/pm/state';
import { ReactRenderer } from '@tiptap/react';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import { currentLinkSourceDocName } from '../internal-link-helpers';
import { MentionSuggestionMenu } from '../mentions/MentionSuggestionMenu';
import {
  currentMentionScope,
  filterMentionSuggestions,
  getCachedMentionPages,
  getCachedMentionPeople,
  loadMentionPages,
  loadMentionPeople,
  mentionPeopleAvailable,
} from '../mentions/mention-discovery';
import { type EditorMentionSuggestion, withTodaySuggestion } from '../mentions/today-mention';
import { subscribePageListCache } from '../page-list-cache';
import { getEditorSourceMode, subscribeEditorSourceMode } from './editor-mode-context';
import { suggestionAllow } from './suggestion-allow';
import {
  createSuggestionPopup,
  destroySuggestionPopup,
  type SuggestionPositionState,
} from './suggestion-floating-ui';

export const mentionSuggestionKey = new PluginKey('documentMentionSuggestion');

function configureMentionSuggestion(editor: Editor) {
  const itemContexts = new WeakMap<EditorMentionSuggestion, { scope: string; query: string }>();
  let lookupError = false;
  type DirectoryResult = {
    pages: Awaited<ReturnType<typeof loadMentionPages>>;
    people: Awaited<ReturnType<typeof loadMentionPeople>>;
    error: boolean;
  };
  type DirectoryLoad = {
    scope: string;
    result: DirectoryResult;
    loading: boolean;
  };
  let directoryChanged: (() => void) | null = null;
  const startDirectoryLoad = () => {
    const scope = currentMentionScope();
    const pages = loadMentionPages();
    const people = mentionPeopleAvailable()
      ? loadMentionPeople()
      : Promise.resolve<Awaited<ReturnType<typeof loadMentionPeople>>>([]);
    const load: DirectoryLoad = {
      scope,
      result: {
        pages: getCachedMentionPages() ?? [],
        people: getCachedMentionPeople(),
        error: false,
      },
      loading: true,
    };
    const changed = () => {
      if (directory === load && scope === currentMentionScope()) directoryChanged?.();
    };
    void Promise.all([
      pages.then(
        (value) => {
          load.result.pages = value;
          changed();
        },
        () => {
          load.result.error = true;
          changed();
        },
      ),
      people.then(
        (value) => {
          load.result.people = value;
          changed();
        },
        () => {
          load.result.error = true;
          changed();
        },
      ),
    ]).then(() => {
      load.loading = false;
      changed();
    });
    return load;
  };
  let directory: DirectoryLoad | null = null;
  const currentDirectory = () => {
    const scope = currentMentionScope();
    if (directory === null || directory.scope !== scope) directory = startDirectoryLoad();
    return directory;
  };
  const suggestionsFrom = (result: DirectoryResult, query: string, scope: string) => {
    lookupError = result.error;
    const items = withTodaySuggestion(
      filterMentionSuggestions(result.pages, result.people, query),
      query,
    );
    for (const item of items) itemContexts.set(item, { scope, query });
    return items;
  };
  return Suggestion<EditorMentionSuggestion>({
    editor,
    pluginKey: mentionSuggestionKey,
    char: '@',
    allowedPrefixes: [' ', '\n', '\t', '('],
    allow: suggestionAllow,
    shouldShow: ({ transaction }) => !isChangeOrigin(transaction),
    items: ({ query }) => {
      const scope = currentMentionScope();
      if (getEditorSourceMode(editor)) return [];
      return suggestionsFrom(currentDirectory().result, query, scope);
    },
    command: ({ editor, range, props: item }) => {
      const context = itemContexts.get(item);
      const active = mentionSuggestionKey.getState(editor.state);
      if (
        getEditorSourceMode(editor) ||
        !active?.active ||
        !context ||
        context.scope !== currentMentionScope() ||
        context.query !== active.query ||
        range.from !== active.range.from ||
        range.to !== active.range.to
      )
        return;
      const content: JSONContent =
        item.kind === 'date'
          ? { type: 'text', text: item.text }
          : item.kind === 'person'
            ? { type: 'userMention', attrs: { userId: item.candidate.userId } }
            : {
                type: 'text',
                text: item.page.title,
                marks: [
                  {
                    type: 'link',
                    attrs: {
                      href:
                        item.page.kind === 'asset'
                          ? encodeHrefPath(item.page.docName)
                          : buildRelativeMarkdownHref(
                              currentLinkSourceDocName(),
                              item.page.docName,
                              null,
                              item.page.docExt,
                            ),
                    },
                  },
                ],
              };
      editor
        .chain()
        .focus()
        .insertContentAt(range, [content, { type: 'text', text: ' ' }])
        .run();
    },
    render: () => {
      let renderer: ReactRenderer<typeof MentionSuggestionMenu> | null = null;
      let current: SuggestionProps<EditorMentionSuggestion> | null = null;
      let selectedIndex = 0;
      let position: (() => void) | null = null;
      let reveal: (() => void) | null = null;
      let unsubscribeMode: (() => void) | null = null;
      let unsubscribePages: (() => void) | null = null;
      let started = false;
      const state: SuggestionPositionState = { popup: null, stopAutoUpdate: null };
      const props = (loading = directory?.loading ?? false) => ({
        items: current?.items ?? [],
        selectedIndex,
        loading,
        error: lookupError,
        onSelect: (item: EditorMentionSuggestion) => current?.command(item),
      });
      const applyRefreshedDirectory = () => {
        if (
          !directory ||
          directory.scope !== currentMentionScope() ||
          !current ||
          getEditorSourceMode(editor)
        )
          return;
        const active = mentionSuggestionKey.getState(editor.state);
        if (!active?.active || active.query === null) return;
        const selected = current.items[selectedIndex];
        const identity = (item: EditorMentionSuggestion) =>
          item.kind === 'person'
            ? `person:${item.candidate.userId}`
            : item.kind === 'file'
              ? `file:${item.page.docName}`
              : `date:${item.text}`;
        current = {
          ...current,
          query: active.query,
          range: active.range,
          items: suggestionsFrom(directory.result, active.query, directory.scope),
        };
        if (
          selected &&
          itemContexts.get(selected)?.query === active.query &&
          !current.items.some((item) => identity(item) === identity(selected))
        ) {
          const retained = filterMentionSuggestions(
            selected.kind === 'file'
              ? directory.result.pages.filter((page) => page.docName === selected.page.docName)
              : [],
            selected.kind === 'person'
              ? directory.result.people.filter(
                  (person) => person.userId === selected.candidate.userId,
                )
              : [],
            active.query,
          )[0];
          if (retained) {
            itemContexts.set(retained, { scope: directory.scope, query: active.query });
            current.items = [...current.items.slice(0, 7), retained];
          }
        }
        const retained = selected
          ? current.items.findIndex((item) => identity(item) === identity(selected))
          : -1;
        selectedIndex =
          retained >= 0 ? retained : Math.min(selectedIndex, Math.max(0, current.items.length - 1));
        renderer?.updateProps(props());
      };
      return {
        onBeforeStart(next) {
          current = next;
          started = false;
          unsubscribeMode?.();
          unsubscribeMode = subscribeEditorSourceMode(editor, (sourceMode) => {
            if (sourceMode && !editor.isDestroyed)
              exitSuggestion(editor.view, mentionSuggestionKey);
          });
          lookupError = false;
          selectedIndex = 0;
          const popup = createSuggestionPopup(() => current, 'document-mention', {
            clipToEditorPane: true,
          });
          state.popup = popup.popup;
          position = popup.doPosition;
          reveal = popup.reveal;
          renderer = new ReactRenderer(MentionSuggestionMenu, {
            editor: next.editor,
            props: props(true),
          });
          popup.popup.appendChild(renderer.element);
          state.stopAutoUpdate = popup.startAutoUpdate();
          directoryChanged = () => {
            if (!started) return;
            applyRefreshedDirectory();
            position?.();
            reveal?.();
          };
          unsubscribePages?.();
          unsubscribePages = subscribePageListCache(() => {
            const pages = getCachedMentionPages();
            if (!pages || !directory || directory.scope !== currentMentionScope()) return;
            directory.result.pages = pages;
            directoryChanged?.();
          });
        },
        onStart(next) {
          if (!mentionSuggestionKey.getState(editor.state)?.active || getEditorSourceMode(editor))
            return;
          current = next;
          renderer?.updateProps(props());
          reveal?.();
          started = true;
          applyRefreshedDirectory();
        },
        onBeforeUpdate(next) {
          current = next;
          selectedIndex = 0;
          renderer?.updateProps(props(true));
        },
        onUpdate(next) {
          if (!mentionSuggestionKey.getState(editor.state)?.active || getEditorSourceMode(editor))
            return;
          current = next;
          selectedIndex = Math.min(selectedIndex, Math.max(0, next.items.length - 1));
          renderer?.updateProps(props());
          applyRefreshedDirectory();
          position?.();
          reveal?.();
        },
        onKeyDown({ event }) {
          if (!current || event.isComposing || editor.view.composing) return false;
          if (event.key === 'Escape') {
            exitSuggestion(editor.view, mentionSuggestionKey);
            return true;
          }
          const items = current.items;
          if (!items.length) return false;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            selectedIndex =
              (selectedIndex + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            renderer?.updateProps(props());
            return true;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            current.command(items[selectedIndex]);
            return true;
          }
          return false;
        },
        onExit() {
          unsubscribeMode?.();
          unsubscribeMode = null;
          unsubscribePages?.();
          unsubscribePages = null;
          directoryChanged = null;
          directory = null;
          destroySuggestionPopup(state);
          renderer?.destroy();
          renderer = null;
          current = null;
          started = false;
          position = null;
          reveal = null;
        },
      };
    },
  });
}

export const MentionSuggestionExtension = Extension.create({
  name: 'documentMentionSuggestion',
  priority: 150,
  addProseMirrorPlugins() {
    return [configureMentionSuggestion(this.editor)];
  },
});
