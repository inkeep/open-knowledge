import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Selection } from '@tiptap/pm/state';

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
}

interface FindTextMatch {
  from: number;
  to: number;
  text: string;
  target: 'text';
}

export type FindRenderedText =
  | { target: 'atom'; text: string; searchPrefixes?: readonly string[] }
  | { target: 'prop'; prop: string; text: string };

export type FindRenderedMatch = FindRenderedText & {
  from: number;
  to: number;
  start: number;
  end: number;
};

export type FindMatchRange = FindTextMatch | FindRenderedMatch;

export type FindMatchTarget = FindMatchRange['target'];

export interface FindCommentText {
  threadId: string;
  messageId: string;
  text: string;
}

export interface FindCommentMatch {
  target: 'comment';
  threadId: string;
  messageId: string;
  occurrence: number;
  text: string;
}

export type FindMatch = FindMatchRange | FindCommentMatch;

export type FindNodeText = (node: ProseMirrorNode) => FindRenderedText[];

export interface FindReplacePluginState {
  query: string;
  options: FindOptions;
  activeIndex: number;
  matches: readonly FindMatch[];
  comments: readonly FindCommentText[];
  ownedSelection: Selection | null;
}

const DEFAULT_FIND_OPTIONS: FindOptions = {
  caseSensitive: false,
  wholeWord: false,
};

export const EMPTY_FIND_STATE: FindReplacePluginState = {
  query: '',
  options: DEFAULT_FIND_OPTIONS,
  activeIndex: 0,
  matches: [],
  comments: [],
  ownedSelection: null,
};
