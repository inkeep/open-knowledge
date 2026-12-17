import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import {
  __resetScrollRestoreCoordination,
  registerLandingScrollOwner,
} from '../scroll-restore-coordination.ts';
import { LineNavigation } from './line-navigation.ts';

const md = new MarkdownManager({ extensions: coreExtensions });

let editor: Editor | null = null;
let host: HTMLElement | null = null;
let scrollIntoView: MockInstance<HTMLElement['scrollIntoView']>;

function openEditor(documentPath: string, body: string): void {
  __resetScrollRestoreCoordination();
  scrollIntoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  host = document.createElement('div');
  document.body.appendChild(host);
  editor = new Editor({
    element: host,
    extensions: [
      ...coreExtensions,
      LineNavigation.configure({ documentPath, getSource: () => body }),
    ],
    content: md.parse(body),
  });
}

function closeEditor(): void {
  editor?.destroy();
  editor = null;
  host?.remove();
  host = null;
  scrollIntoView.mockRestore();
  __resetScrollRestoreCoordination();
}

describe('jumping to a line from the Links panel', () => {
  const DOC = 'line-nav-doc';
  const BODY = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.\n';

  function clickRow(line: number) {
    const detail: LintNavDetail = { documentPath: DOC, line, column: 1 };
    window.dispatchEvent(new CustomEvent<LintNavDetail>(LINT_NAV_EVENT, { detail }));
  }

  beforeEach(() => openEditor(DOC, BODY));
  afterEach(closeEditor);

  test('scrolls the line block into view and places the caret in it', () => {
    clickRow(3);

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const { $from } = editor?.state.selection ?? {};
    expect($from?.parent.textContent).toBe('First paragraph.');
  });

  test('supersedes a position-preserving landing rather than standing down under it', () => {
    const supersede = vi.fn();
    registerLandingScrollOwner(DOC, { yieldsToNavigation: true, supersede });

    clickRow(3);

    expect(supersede).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const { $from } = editor?.state.selection ?? {};
    expect($from?.parent.textContent).toBe('First paragraph.');
  });

  test('stands down whole while a landing that is itself a navigation owns the scroller', () => {
    registerLandingScrollOwner(DOC, { yieldsToNavigation: false, supersede: vi.fn() });
    const before = editor?.state.selection.$from.parent.textContent;

    clickRow(3);

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(editor?.state.selection.$from.parent.textContent).toBe(before);
  });

  test('a landing on another document does not gate this one', () => {
    registerLandingScrollOwner('some-other-doc', {
      yieldsToNavigation: false,
      supersede: vi.fn(),
    });

    clickRow(3);

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
