import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { StrictMode, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { emitStartComment } from '@/comments/thread-bus';
import { V1CommentSelectionAffordance } from '@/comments/V1CommentSelectionAffordance';
import { V1CommentAnchorLayer } from '@/comments/v1-anchor-decorations';
import { listCommentThreads } from '@/comments/v1-client';
import {
  captureCommentSelection,
  commentTextTarget,
  registerPendingCommentAnchor,
} from '@/comments/v1-lifecycle';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { buildMediaJsxNodeData } from '../image-upload';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import { JsxComponent } from './jsx-component';
import { SelectionStatePlugin } from './selection-state-plugin';
import { SourceDirtyObserver } from './source-dirty-observer';

const instance = vi.hoisted(() => ({ id: '' }));
vi.mock(import('@/editor/DocumentContext'), async (importOriginal) => ({
  ...(await importOriginal()),
  useOptionalDocumentContext: () =>
    ({ principal: { id: 'comment-author' } }) as ReturnType<
      typeof import('@/editor/DocumentContext').useOptionalDocumentContext
    >,
}));
vi.mock(import('@/lib/server-instance-store'), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerInstanceId: () => instance.id,
}));
vi.mock(import('@/comments/v1-client'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listCommentThreads: vi.fn(actual.listCommentThreads) };
});
vi.mock(import('@/comments/v1-lifecycle'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, registerPendingCommentAnchor: vi.fn(actual.registerPendingCommentAnchor) };
});

type Surface = 'browser' | 'cloud-desktop' | 'cloud-desktop-note';

function openOn(surface: Surface): void {
  if (surface === 'browser') return;
  const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1');
  const server = parseCloudServer('https://cloud.example');
  if (brainId === undefined || server === undefined) throw new Error('a fixture value was refused');
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    windowKind: surface === 'cloud-desktop-note' ? 'note' : 'main',
    config: { mcpLauncher: 'cloud' },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'ada' }, workspaceId: 'w-1', brainId },
    name: 'Cloud brain',
  });
}

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(() => {
  instance.id = crypto.randomUUID();
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/comments'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
          } satisfies PublicApiOutputs['brains']['comments']['list']),
        )
      : beneath(input, init),
  );
});

afterEach(() => {
  delete (window as { okDesktop?: unknown }).okDesktop;
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
  vi.mocked(registerPendingCommentAnchor).mockClear();
  vi.unstubAllGlobals();
});

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = [
  ...sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  ),
  SourceDirtyObserver,
  SelectionStatePlugin,
];

function Host({
  source,
  onEditor,
  editable,
  docId,
}: {
  source: string;
  onEditor: (editor: Editor) => void;
  editable: boolean;
  docId: string;
}) {
  const editor = useEditor({
    extensions,
    editable,
    content: manager.parse(source),
    immediatelyRender: false,
    onCreate: ({ editor: createdEditor }) => onEditor(createdEditor),
  });
  const [target] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(target);
    return () => target.remove();
  }, [target]);
  return (
    <>
      {createPortal(<EditorContent editor={editor} />, target)}
      {editor && <V1CommentAnchorLayer editor={editor} docId={docId} />}
      {editor && (
        <TooltipProvider>
          <V1CommentSelectionAffordance
            editor={editor}
            documentPath={docId}
            docId={docId}
            shortcutEnabled={false}
          />
        </TooltipProvider>
      )}
    </>
  );
}

async function mountEditor(
  source: string,
  {
    editable = true,
    surface = 'browser',
    insert,
    docId = 'doc_01m7p56r9wf3jtg6dpvx1et013',
  }: { editable?: boolean; surface?: Surface; insert?: JSONContent; docId?: string } = {},
): Promise<Editor> {
  openOn(surface);
  let editor: Editor | undefined;
  renderWithI18n(
    <StrictMode>
      <Host
        source={source}
        editable={editable}
        docId={docId}
        onEditor={(value) => {
          editor = value;
        }}
      />
    </StrictMode>,
  );
  await waitFor(() => expect(editor).toBeDefined());
  if (!editor) throw new Error('editor not mounted');
  if (insert) {
    const mounted = editor;
    act(() => {
      mounted.commands.insertContentAt(mounted.state.doc.child(0).nodeSize, insert);
    });
  }
  await waitFor(() => expect(document.querySelector('.jsx-component-wrapper')).not.toBeNull());
  return editor;
}

function commentButton(): HTMLButtonElement {
  const button = screen.getByTestId('jsx-component-ask-ai-btn');
  if (!(button instanceof HTMLButtonElement)) throw new Error('not a button');
  return button;
}

describe('the comment button on a component', () => {
  test('is a plain comment button when comments cannot reach an agent', async () => {
    await mountEditor('<Math formula="x^2" />\n');

    const button = commentButton();
    expect(button).toHaveAccessibleName('Comment on this Math');
    expect(button.querySelector('.lucide-message-square')).not.toBeNull();
    expect(button.querySelector('.lucide-sparkles')).toBeNull();
  });

  test('offers to ask AI in a Cloud brain window on Desktop, where comments can run agents', async () => {
    await mountEditor('<Math formula="x^2" />\n', { surface: 'cloud-desktop' });

    const button = commentButton();
    expect(button).toHaveAccessibleName('Comment or ask AI about this Math');
    expect(button.querySelector('.lucide-sparkles')).not.toBeNull();
  });

  test('is a plain comment button in a note window, even where Desktop runs agents', async () => {
    await mountEditor('<Math formula="x^2" />\n', { surface: 'cloud-desktop-note' });

    const button = commentButton();
    expect(button).toHaveAccessibleName('Comment on this Math');
    expect(button.querySelector('.lucide-message-square')).not.toBeNull();
  });

  test('selects the clicked component for a comment after a position shift', async () => {
    const source = 'Before.\n\n<Math formula="x^2" />\n\nAfter.\n';
    const editor = await mountEditor(source);
    const target = editor.state.doc.child(1);
    const button = commentButton();

    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('Shifted ', 1));
      fireEvent.click(button);
    });

    expect(editor.state.selection.from).toBe(editor.state.doc.child(0).nodeSize);
    expect(editor.state.doc.nodeAt(editor.state.selection.from)).toBe(target);
    expect(manager.serialize(editor.getJSON())).toBe(source.replace('Before.', 'Shifted Before.'));
  });

  test.each([
    {
      image: 'with alt text',
      source: 'Intro.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n',
      quote: 'Architecture diagram',
    },
    {
      image: 'with no alt text, loaded from the file',
      source: 'Intro.\n\n<img src="photos/diagram.png" />\n\nAfter.\n',
      quote: 'diagram.png',
    },
    {
      image: 'with no alt text, just inserted in the editor',
      source: 'Intro.\n\nAfter.\n',
      insert: buildMediaJsxNodeData('jsx-img', mediaSrcOfAssetPath('assets/team chart.png')),
      quote: 'team chart.png',
    },
  ])(
    'opens the comment composer for an image $image, quoting $quote',
    async ({ source, insert, quote }) => {
      const editor = await mountEditor(source, { insert });

      act(() => {
        fireEvent.click(commentButton());
      });

      await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
      expect(
        screen.queryByText('Select text in the document, then continue this comment.'),
      ).toBeNull();
      await userEvent.keyboard('Check the labels');
      await expect.element(page.getByRole('button', { name: 'Add Comment (Enter)' })).toBeEnabled();
      const { from, to } = editor.state.selection;
      expect(editor.state.doc.nodeAt(from)?.attrs.componentName).toBe('img');
      const captured = captureCommentSelection(editor, { from, to });
      expect(captured?.text).toBe(quote);
      if (captured) expect(commentTextTarget(editor, captured)).toMatchObject({ quote });
    },
  );

  test('rings the image itself, not its column-wide wrapper, while its comment is being written', async () => {
    await mountEditor('Intro.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n');
    const node = document.querySelector<HTMLElement>('.node-jsxComponent');
    const image = document.querySelector<HTMLElement>('.jsx-component-wrapper .ok-image-slot');
    if (node === null || image === null) throw new Error('image not rendered');
    expect(getComputedStyle(image).outlineStyle).toBe('none');

    act(() => {
      fireEvent.click(commentButton());
    });

    await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
    await waitFor(() => expect(getComputedStyle(image).outlineStyle).toBe('solid'));
    expect(node.style.backgroundColor).toBe('');
    expect(getComputedStyle(node).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  });

  test('highlights an image with a one-letter alt that a posted comment quotes', async () => {
    const docId = generateResourceId('document');
    const thread: CommentThread = {
      brainId: BRAIN_ID,
      id: 'posted-thread',
      documentId: docId,
      path: null,
      passage: null,
      target: { kind: 'text', quote: 'a' },
      visibility: 'shared',
      createdBy: { id: 'comment-author', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
      messages: [],
    };
    vi.mocked(listCommentThreads).mockResolvedValueOnce({ ok: true, value: [thread] });

    await mountEditor('Intro.\n\n<img src="diagram.png" alt="a" />\n\nAfter.\n', { docId });

    const highlight = document.querySelector<HTMLElement>('.node-jsxComponent');
    await waitFor(() => expect(highlight?.dataset.commentThread).toBe('posted-thread'));
    const image = document.querySelector<HTMLElement>('.jsx-component-wrapper .ok-image-slot');
    if (image === null) throw new Error('image not rendered');
    expect(getComputedStyle(image).outlineStyle).toBe('solid');
  });

  test.each([
    { target: 'an image', writesMark: false },
    { target: 'text', writesMark: true },
  ])(
    'posting a comment on $target waits for a highlight mark: $writesMark',
    async ({ target, writesMark }) => {
      const editor = await mountEditor(
        'Intro words.\n\n<img src="diagram.png" alt="Architecture diagram" />\n\nAfter.\n',
      );

      if (target === 'text') {
        act(() => {
          editor.commands.setTextSelection({ from: 1, to: 6 });
          emitStartComment(editor);
        });
      } else {
        act(() => {
          fireEvent.click(commentButton());
        });
      }
      await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
      await userEvent.keyboard('Check this');
      await userEvent.click(page.getByRole('button', { name: 'Add Comment (Enter)' }));

      await expect
        .element(page.getByRole('textbox', { name: 'Add a comment' }))
        .not.toBeInTheDocument();
      expect(vi.mocked(registerPendingCommentAnchor).mock.calls.length > 0).toBe(writesMark);
    },
  );

  test('is absent, with the other editing controls, from read-only components', async () => {
    await mountEditor('<Callout title="Group">\n<Math formula="x^2" />\n</Callout>\n', {
      editable: false,
      surface: 'cloud-desktop',
    });

    expect(screen.queryByTestId('jsx-component-ask-ai-btn')).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: /Delete |properties|Comment on this|Comment or ask AI|Move up|Move down|Edit .* source/i,
        hidden: true,
      }),
    ).toBeNull();
  });
});
