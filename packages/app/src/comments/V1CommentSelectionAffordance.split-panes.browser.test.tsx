import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { emitStartComment } from './thread-bus';
import type { useCommentDraft } from './use-comment-draft';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';

const fixture = vi.hoisted(() => ({
  workspaceId: '',
  drafts: new Map<string, Pick<ReturnType<typeof useCommentDraft>, 'ready' | 'error'>>(),
}));

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: { id: 'comment-author' } }),
}));
vi.mock('@/lib/server-instance-store', () => ({
  useServerInstanceId: () => fixture.workspaceId,
}));
vi.mock('./use-mentionable-agents', () => ({ useMentionableAgents: () => [] }));
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));
vi.mock('./use-comment-draft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-comment-draft')>();
  return {
    ...actual,
    useCommentDraft: (options: Parameters<typeof actual.useCommentDraft>[0]) => {
      const draft = actual.useCommentDraft(options);
      fixture.drafts.set(options.id, draft);
      return draft;
    },
  };
});

beforeEach(() => {
  fixture.workspaceId = crypto.randomUUID();
  fixture.drafts.clear();
  setBrowserBrainId('6fa459ea-ee8a-4ca4-894e-db77e160355e');
});

afterEach(async () => {
  try {
    await waitFor(() => {
      for (const [id, draft] of fixture.drafts) {
        if (draft.ready !== true) {
          throw new Error(`Comment draft ${id} is not ready`, { cause: draft.error });
        }
      }
    });
  } finally {
    cleanup();
    setBrowserBrainId(null);
  }
});

function pane(text: string): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({ element: host, extensions: [StarterKit], content: `<p>${text}</p>` });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.commands.setTextSelection({ from: 1, to: text.length + 1 });
  return editor;
}

test('starting a comment in one of two split panes opens a composer in that pane only', async () => {
  const left = pane('Left pane passage.');
  const right = pane('Right pane passage.');
  renderWithI18n(
    <TooltipProvider>
      <V1CommentSelectionAffordance
        editor={left}
        documentPath="left.md"
        docId="left-doc"
        shortcutEnabled={false}
      />
      <V1CommentSelectionAffordance
        editor={right}
        documentPath="right.md"
        docId="right-doc"
        shortcutEnabled
      />
    </TooltipProvider>,
  );

  act(() => emitStartComment(right));

  expect(await screen.findByRole('textbox', { name: 'Add a comment' })).toBeTruthy();
  await waitFor(() => expect(fixture.drafts.size).toBe(1));
  expect(screen.getAllByRole('textbox', { name: 'Add a comment' })).toHaveLength(1);
  expect([...fixture.drafts.keys()][0]).toContain('right-doc');
});

test('the add-comment shortcut opens a composer only in the pane that has focus, when both panes show the page', async () => {
  const left = pane('Same page passage.');
  const right = pane('Same page passage.');
  renderWithI18n(
    <TooltipProvider>
      <V1CommentSelectionAffordance
        editor={left}
        documentPath="page.md"
        docId="page-doc"
        shortcutEnabled
      />
      <V1CommentSelectionAffordance
        editor={right}
        documentPath="page.md"
        docId="page-doc"
        shortcutEnabled
      />
    </TooltipProvider>,
  );
  right.view.focus();
  expect(document.activeElement).toBe(right.view.dom);

  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);

  expect(await screen.findByRole('textbox', { name: 'Add a comment' })).toBeTruthy();
  await waitFor(() => expect(fixture.drafts.size).toBe(1));
  expect(screen.getAllByRole('textbox', { name: 'Add a comment' })).toHaveLength(1);
});
