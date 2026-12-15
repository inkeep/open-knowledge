import { EditorView as CodeMirrorView } from '@codemirror/view';
import { RawMdxFallback } from '@inkeep/openknowledge-core/extensions/raw-mdx-fallback';
import { act, cleanup, render, waitFor, within } from '@testing-library/react';
import { Editor, type NodeViewProps } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { i18n } from '@/lib/i18n';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { RawMdxFallbackView } from './RawMdxFallbackCMView';

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

const originalFetch = globalThis.fetch;

function makeEditor(): NodeViewProps['editor'] {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    isDestroyed: false,
    isEditable: true,
    extensionManager: { extensions: [] },
    commands: {
      undo: () => true,
      redo: () => true,
    },
    chain: () => ({
      focus: () => ({
        setNodeSelection: () => ({
          deleteSelection: () => ({
            run: () => true,
          }),
        }),
      }),
    }),
    on: (event: string, handler: (...args: unknown[]) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.get(event)?.delete(handler);
    },
  } as unknown as NodeViewProps['editor'];
}

function makeProps(editor = makeEditor()): NodeViewProps {
  return {
    editor,
    node: {
      attrs: { reason: 'Parse failed' },
      textContent: '# heading\n\nbody',
    },
    getPos: () => 0,
  } as unknown as NodeViewProps;
}

function Harness({ props, wordWrap }: { props: NodeViewProps; wordWrap: boolean }) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': wordWrap }}>
      <RawMdxFallbackView {...props} />
    </PersonalSettingsTestProvider>
  );
}

async function findCmContent(container: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => {
    expect(container.querySelector('.cm-content')).toBeTruthy();
  });
  return container.querySelector<HTMLElement>('.cm-content');
}

beforeEach(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (brainApiRoute(input) === 'tags') {
      return Response.json({ tags: [] });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  i18n.activate('en');
});

describe('RawMdxFallbackView word-wrap preference wiring', () => {
  test('RawMdxFallbackView names the nested CodeMirror textbox', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={true} />);

    const content = await findCmContent(container);
    expect(within(container).getByRole('textbox', { name: /\S/ })).toBe(content);
  });

  test('renames the mounted nested CodeMirror textbox when the app language changes', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={true} />);
    const content = await findCmContent(container);
    expect(
      within(container).getByRole('textbox', { name: 'Editing broken MDX source: Parse failed' }),
    ).toBe(content);

    await act(() => dynamicActivate('fr'));

    expect(
      within(container).getByRole('textbox', {
        name: "Modification d'une source MDX cassée : Parse failed",
      }),
    ).toBe(content);
  });

  test('applies editor.wordWrap to the nested CodeMirror instance', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={false} />);

    const content = await findCmContent(container);

    await waitFor(() => expect(getComputedStyle(content).whiteSpace).toBe('pre'));
  });

  test('hot-swaps nested CodeMirror line wrapping without remounting', async () => {
    const props = makeProps();
    const { container, rerender } = render(<Harness props={props} wordWrap={true} />);

    const content = await findCmContent(container);
    const cmEditor = container.querySelector('.cm-editor');
    expect(getComputedStyle(content).whiteSpace).toBe('break-spaces');

    rerender(<Harness props={props} wordWrap={false} />);

    await waitFor(() => {
      expect(getComputedStyle(content).whiteSpace).toBe('pre');
    });
    expect(container.querySelector('.cm-editor')).toBe(cmEditor);
  });
});

test('keeps edits entered as the raw source box mounts in typing order', async ({
  onTestFinished,
}) => {
  const original = 'Original step body.';
  const editor = new Editor({
    extensions: [StarterKit, RawMdxFallback],
    content: {
      type: 'doc',
      content: [{ type: 'rawMdxFallback', content: [{ type: 'text', text: original }] }],
    },
  });
  onTestFinished(() => editor.destroy());

  const enterSpaceOnMount = (container: HTMLDivElement | null) => {
    if (!container) return;
    const cm = CodeMirrorView.findFromDOM(within(container).getByRole('textbox'));
    if (!cm) throw new Error('The mounted raw source box has no CodeMirror view');
    cm.focus();
    cm.dispatch({
      changes: { from: original.length, insert: ' ' },
      selection: { anchor: original.length + 1 },
    });
  };

  const props = makeProps(editor);
  const view = () => (
    <div ref={enterSpaceOnMount}>
      <Harness props={{ ...props, node: editor.state.doc.child(0) }} wordWrap={false} />
    </div>
  );
  const { getByRole, rerender } = render(view());
  const textbox = getByRole('textbox');
  expect(editor.state.doc.textContent).toBe(`${original} `);
  rerender(view());
  await userEvent.keyboard('EDITED');
  expect(editor.state.doc.textContent).toBe(`${original} EDITED`);

  editor.view.dispatch(editor.state.tr.insertText('Shared edit. ', 1));
  rerender(view());
  expect(textbox.textContent).toBe(`Shared edit. ${original} EDITED`);
});
