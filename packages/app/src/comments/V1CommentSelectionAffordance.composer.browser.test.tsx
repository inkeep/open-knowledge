import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Schema } from '@tiptap/pm/model';
import type { Editor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { paintsOnTop } from '../../tests/foundation/paints-on-top.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const captured = {
  startComment: null as (() => void) | null,
  collapsedTo: [] as number[],
  operations: [] as unknown[],
  enqueueOptions: [] as unknown[],
  registered: [] as string[],
};

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actualMentionInput = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actualMentionInput,
    ComposerMentionInput: ({
      ref,
      ariaLabel,
      onEmptyChange,
    }: {
      ref?: { current: unknown };
      ariaLabel: string;
      onEmptyChange: (empty: boolean) => void;
    }) => (
      <input
        aria-label={ariaLabel}
        ref={(element) => {
          if (ref === undefined || ref === null || element === null) return;
          ref.current = { focus: () => element.focus(), clear: () => {}, getContent: () => ({}) };
        }}
        onChange={(event) => onEmptyChange(event.target.value.length === 0)}
      />
    ),
  };
});

vi.doMock('@/editor/utils/get-editor-view', async (importOriginal) => {
  const actualEditorView = await importOriginal<typeof import('@/editor/utils/get-editor-view')>();
  return { ...actualEditorView, getEditorView: () => null };
});
vi.doMock('../editor/mentions/mention-discovery', async (importOriginal) => {
  const actualDiscovery =
    await importOriginal<typeof import('../editor/mentions/mention-discovery')>();
  return {
    ...actualDiscovery,
    loadMentionPeople: async () => [],
    loadMentionPages: async () => [],
  };
});
vi.doMock('./use-comment-draft', async (importOriginal) => {
  const actualDraft = await importOriginal<typeof import('./use-comment-draft')>();
  return {
    ...actualDraft,
    useCommentDraftScope: () => null,
    useCommentDraft: () => {
      const [state, setState] = useState({
        value: { body: '', mentions: [], visibility: 'shared' as const },
        revision: 0,
      });
      return {
        ...state,
        setValue: (value: typeof state.value) =>
          setState((previous) => ({ value, revision: previous.revision + 1 })),
        acknowledged: false,
        error: null,
        flush: async () => {},
        enqueue: async (
          _revision: number,
          operation: unknown,
          _anchor: unknown,
          options: unknown,
        ) => {
          captured.operations.push(operation);
          captured.enqueueOptions.push(options);
          return true;
        },
      };
    },
  };
});
vi.doMock('./thread-bus', async (importOriginal) => {
  const actualThreadBus = await importOriginal<typeof import('./thread-bus')>();
  return {
    ...actualThreadBus,
    emitStartComment: () => captured.startComment?.(),
    subscribeStartComment: (_editor: unknown, listener: () => void) => {
      captured.startComment = listener;
      return () => {
        captured.startComment = null;
      };
    },
  };
});
vi.doMock('./v1-anchor-decorations', async (importOriginal) => {
  const actualDecorations = await importOriginal<typeof import('./v1-anchor-decorations')>();
  return {
    ...actualDecorations,
    setV1CommentDraftRange: () => {},
    v1CommentDraftRange: () => null,
  };
});
vi.doMock('./v1-lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./v1-lifecycle')>();
  return {
    ...actual,
    captureCommentSelection: () => ({ from: 1, to: 3, text: 'hi' }),
    commentRangeCannotHoldMark: actual.commentRangeCannotHoldMark,
    commentTextTarget: actual.commentTextTarget,
    createAnchoredCommentThread: vi.fn(),
    isReadOnlyCommentEditor: actual.isReadOnlyCommentEditor,
    registerPendingCommentAnchor: (operationId: string) => {
      captured.registered.push(operationId);
      return () => {};
    },
  };
});

const textSchema = new Schema({
  nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} },
});

function selectedTextEditor({
  editable = true,
  setTextSelection = () => {},
}: {
  editable?: boolean;
  setTextSelection?: (position: number) => void;
} = {}): Editor {
  return {
    isDestroyed: false,
    isEditable: editable,
    state: {
      selection: { from: 1, to: 3, empty: false, ranges: [] },
      doc: textSchema.node('doc', null, [
        textSchema.node('paragraph', null, [textSchema.text('hi there')]),
      ]),
    },
    commands: { setTextSelection },
  } as unknown as Editor;
}

afterEach(() => {
  cleanup();
  captured.startComment = null;
  captured.collapsedTo.length = 0;
  captured.operations.length = 0;
  captured.enqueueOptions.length = 0;
  captured.registered.length = 0;
});

async function enterComment(body: string): Promise<void> {
  const field = screen.getByRole('textbox', { name: 'Add a comment' });
  const paragraph = field.querySelector('p');
  if (!paragraph) throw new Error('Missing comment editor paragraph');
  await act(async () => {
    paragraph.textContent = body;
    fireEvent.input(field);
  });
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Add Comment (Enter)' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
}

test('in Cloud, arrow keys select visibility and move to and from the submit button', async () => {
  const cloudPage = document.createElement('meta');
  cloudPage.name = LAUNCHER_SHELL_META_NAME;
  cloudPage.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(cloudPage);
  onTestFinished(() => cloudPage.remove());
  const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
  const editor = {
    isDestroyed: false,
    state: { selection: { from: 1, to: 3, empty: false, ranges: [] } },
  } as unknown as Editor;
  renderWithI18n(
    <V1CommentSelectionAffordance
      editor={editor}
      documentPath="example.md"
      docId="doc-1"
      shortcutEnabled={false}
    />,
  );
  await act(async () => captured.startComment?.());

  await enterComment('A comment');
  expect(screen.getByRole('textbox', { name: 'Add a comment' }).style.minHeight).toBe('64px');
  const publicOption = screen.getByRole('radio', { name: 'Everyone' });
  const privateOption = screen.getByRole('radio', { name: 'Only me' });
  const submit = screen.getByRole('button', { name: 'Add Comment (Enter)' });

  const press = async (target: HTMLElement, key: string) => {
    fireEvent.keyDown(target, { key });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  };

  act(() => publicOption.focus());
  await press(publicOption, 'ArrowRight');
  expect(document.activeElement).toBe(privateOption);
  expect(privateOption.getAttribute('aria-checked')).toBe('true');

  await press(privateOption, 'ArrowLeft');
  expect(document.activeElement).toBe(publicOption);
  expect(publicOption.getAttribute('aria-checked')).toBe('true');

  await press(publicOption, 'ArrowRight');
  expect(document.activeElement).toBe(privateOption);

  await press(privateOption, 'ArrowRight');
  expect(document.activeElement).toBe(submit);
  expect(privateOption.getAttribute('aria-checked')).toBe('true');

  await press(submit, 'ArrowLeft');
  expect(document.activeElement).toBe(privateOption);
  await press(privateOption, 'ArrowLeft');
  expect(document.activeElement).toBe(publicOption);
  expect(publicOption.getAttribute('aria-checked')).toBe('true');
});

test('posting on a local brain queues a private comment and collapses the selection', async () => {
  const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
  const editor = selectedTextEditor({
    setTextSelection: (position) => captured.collapsedTo.push(position),
  });
  renderWithI18n(
    <V1CommentSelectionAffordance
      editor={editor}
      documentPath="example.md"
      docId="doc-1"
      shortcutEnabled={false}
    />,
  );
  await act(async () => captured.startComment?.());
  await enterComment('A comment');
  expect(screen.queryByRole('radio', { name: 'Everyone' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Only me' })).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
  });

  expect(captured.operations).toMatchObject([
    { kind: 'create', payload: { visibility: 'private' } },
  ]);
  expect(captured.collapsedTo).toEqual([3]);
  expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
});

test.each([
  { editable: true, writesMark: true },
  { editable: false, writesMark: false },
])(
  'an editor with editable $editable queues the quoted passage and waits for a highlight mark: $writesMark',
  async ({ editable, writesMark }) => {
    const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
    const editor = selectedTextEditor({ editable });
    renderWithI18n(
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="example.md"
        docId="doc-1"
        shortcutEnabled={false}
      />,
    );
    await act(async () => captured.startComment?.());
    await enterComment('A comment');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
    });

    expect(captured.operations).toEqual([
      expect.objectContaining({
        kind: 'create',
        payload: expect.objectContaining({
          target: { kind: 'text', quote: 'hi', prefix: '', suffix: ' there' },
        }),
      }),
    ]);
    expect(captured.enqueueOptions).toEqual([{ writesMark }]);
    expect(captured.registered).toHaveLength(writesMark ? 1 : 0);
  },
);

test('in the Cloud desktop app, a new private comment can ask one of your agents', async () => {
  const { registerAgent, reloadRegisteredAgentsFromStorage } = await import(
    '@/lib/acp/registered-agents'
  );
  const { setBrainRuntime } = await import('@/lib/runtime-profile');
  const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
  const brainId = parseCloudBrainId('11111111-1111-4111-8111-111111111111');
  const server = parseCloudServer('https://cloud.example');
  if (brainId === undefined || server === undefined) throw new Error('Invalid Cloud brain fixture');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Example',
  });
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    config: {
      mcpLauncher: 'cloud',
      projectKind: 'cloud',
      projectPath: '',
      cloudProject: { projectUrl: 'https://cloud.example/projects/p-1' },
    },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  try {
    const editor = selectedTextEditor();
    renderWithI18n(
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="example.md"
        docId="doc-1"
        shortcutEnabled={false}
      />,
    );
    await act(async () => captured.startComment?.());
    const field = screen.getByRole('textbox', { name: 'Add a comment' });
    await act(async () => {
      const paragraph = field.querySelector('p');
      if (!paragraph) throw new Error('Missing comment editor paragraph');
      field.focus();
      paragraph.textContent = '@Co';
      document.getSelection()?.collapse(paragraph.firstChild, '@Co'.length);
      fireEvent.input(field);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Mention your agent Codex' }));
    await enterComment('Codex tighten this');
    fireEvent.click(screen.getByRole('radio', { name: 'Only me' }));
    expect(field.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
    });

    expect(captured.operations).toEqual([
      expect.objectContaining({
        kind: 'create',
        payload: expect.objectContaining({
          visibility: 'private',
          body: '<@a:codex-acp> tighten this',
        }),
      }),
    ]);
  } finally {
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    switchBrainScope({ brainPath: null });
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  }
});

describe('the comment composer beside a modal dialog', () => {
  type ModalProps = { open: boolean; onOpenChange: (open: boolean) => void };

  function ReportBugDialog({ open, onOpenChange }: ModalProps) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Report a bug</DialogTitle>
          <DialogDescription>Describe what happened</DialogDescription>
        </DialogContent>
      </Dialog>
    );
  }

  function DiscardChangesAlert({ open, onOpenChange }: ModalProps) {
    return (
      <AlertDialog open={open} onOpenChange={onOpenChange}>
        <AlertDialogContent>
          <AlertDialogTitle>Discard changes</AlertDialogTitle>
          <AlertDialogDescription>Unsaved edits are lost</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  test.each([
    { kind: 'dialog', role: 'dialog', Modal: ReportBugDialog },
    { kind: 'alert dialog', role: 'alertdialog', Modal: DiscardChangesAlert },
  ])(
    'an open $kind paints above the composer, which is on top again once it closes',
    async ({ role, Modal }) => {
      const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
      const editor = selectedTextEditor();
      function ComposerThenModal() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <V1CommentSelectionAffordance
              editor={editor}
              documentPath="example.md"
              docId="doc-1"
              shortcutEnabled={false}
            />
            <Button onClick={() => setOpen(true)}>Open modal</Button>
            <Modal open={open} onOpenChange={setOpen} />
          </>
        );
      }
      renderWithI18n(<ComposerThenModal />);
      await act(async () => captured.startComment?.());
      const composer = screen.getByTestId('comment-composer');
      expect(paintsOnTop(composer)).toBe(true);

      fireEvent.click(screen.getByRole('button', { name: 'Open modal' }));
      const modal = await screen.findByRole(role);
      expect(paintsOnTop(composer)).toBe(false);

      fireEvent.keyDown(modal, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole(role)).toBeNull());
      await waitFor(() => expect(paintsOnTop(composer)).toBe(true));
    },
  );

  test('a dialog backdrop left in a parked editor tab does not push the composer down', async () => {
    const parked = document.createElement('div');
    parked.setAttribute('data-ok-parked', '');
    const backdrop = document.createElement('div');
    backdrop.setAttribute('data-slot', 'dialog-overlay');
    parked.append(backdrop);
    document.body.append(parked);
    onTestFinished(() => parked.remove());
    const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
    renderWithI18n(
      <V1CommentSelectionAffordance
        editor={selectedTextEditor()}
        documentPath="example.md"
        docId="doc-1"
        shortcutEnabled={false}
      />,
    );
    await act(async () => captured.startComment?.());

    expect(getComputedStyle(screen.getByTestId('comment-composer')).zIndex).toBe('60');
  });
});

describe('the comment composer while the editor is hidden', () => {
  async function hideEditorPane() {
    const { paneVisibilityStore } = await import('@/lib/pane-visibility-store');
    act(() =>
      paneVisibilityStore.publish({
        editor: { open: false, onScreen: false },
        agents: null,
        terminal: null,
      }),
    );
  }

  afterEach(async () => {
    const { __resetPaneVisibilityStoreForTests } = await import('@/lib/pane-visibility-store');
    __resetPaneVisibilityStoreForTests();
  });

  test('hiding the editor with focus in the composer moves focus to the Editor button', async () => {
    const editorButton = document.createElement('button');
    editorButton.setAttribute('data-header-pane-button', 'editor');
    document.body.append(editorButton);
    onTestFinished(() => editorButton.remove());
    const { V1CommentSelectionAffordance } = await import('./V1CommentSelectionAffordance');
    renderWithI18n(
      <V1CommentSelectionAffordance
        editor={selectedTextEditor()}
        documentPath="example.md"
        docId="doc-1"
        shortcutEnabled={false}
      />,
    );
    await act(async () => captured.startComment?.());
    const field = screen.getByRole('textbox', { name: 'Add a comment' });
    act(() => field.focus());
    expect(document.activeElement).toBe(field);
    expect(screen.getByTestId('comment-composer').classList.contains('hidden')).toBe(false);

    await hideEditorPane();

    expect(document.activeElement).toBe(editorButton);
    expect(screen.getByTestId('comment-composer').classList.contains('hidden')).toBe(true);
  });
});
