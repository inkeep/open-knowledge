import { cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

let editor: Editor;

afterEach(() => {
  cleanup();
  editor.destroy();
});

function Documents({ shown }: { shown: 'notes' | 'other' }) {
  return (
    <>
      <ParkingActivity visible={shown === 'notes'}>
        <EditorDocumentActivityProvider active={shown === 'notes'} documentPath="notes">
          <EditorContent editor={editor} />
        </EditorDocumentActivityProvider>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'other'}>
        <p>Other notes</p>
      </ParkingActivity>
    </>
  );
}

function paragraphWith(inline: object) {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'before ' }, inline, { type: 'text', text: ' after' }],
      },
    ],
  };
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}

const CALLOUT = {
  type: 'jsxInline',
  attrs: {
    componentName: 'Callout',
    sourceRaw: '<Callout type="warning" title="careful" />',
    props: { type: 'warning', title: 'careful' },
  },
};

async function inlineGear(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline] [data-jsx-gear]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
}

async function openInlineProperties(title: string): Promise<void> {
  if (title === 'Inline Math Properties') return;
  await userEvent.click(await inlineGear());
}

async function expectPanelSurvivesParking(content: object, title: string) {
  editor = new Editor({ extensions: sharedExtensions, content });
  const view = renderWithI18n(<Documents shown="notes" />);
  editor.commands.setNodeSelection('before '.length + 1);
  await openInlineProperties(title);
  const panel = await screen.findByRole('dialog', { name: title });
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));

  view.rerender(<Documents shown="other" />);
  expect(panel.checkVisibility()).toBe(false);

  view.rerender(<Documents shown="notes" />);
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));
  await frames(10);
  expect(panel.isConnected).toBe(true);
  expect(panel).toHaveAttribute('data-open');
}

test('Inline Math Properties left open is open again when its document returns, and stays open', async () => {
  await expectPanelSurvivesParking(
    paragraphWith({ type: 'mathInline', attrs: { formula: 'e^{i\\pi} + 1 = 0' } }),
    'Inline Math Properties',
  );
});

test.each([
  ['Inline Math Properties', { type: 'mathInline', attrs: { formula: 'x^2' } }],
  ['Callout Properties', CALLOUT],
])('closing %s with Escape puts the cursor right after it', async (title, inline) => {
  editor = new Editor({ extensions: sharedExtensions, content: paragraphWith(inline) });
  renderWithI18n(<Documents shown="notes" />);
  const widgetAt = 'before '.length + 1;
  editor.commands.setNodeSelection(widgetAt);
  await openInlineProperties(title);
  const panel = await screen.findByRole('dialog', { name: title });
  await waitFor(() => expect(panel.checkVisibility()).toBe(true));

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(panel.isConnected).toBe(false));
  const { selection } = editor.state;
  expect(selection.empty).toBe(true);
  expect(selection.$from.nodeAfter?.text).toBe(' after');
  expect(editor.view.hasFocus()).toBe(true);
});

test.each([
  ['Inline Math Properties', { type: 'mathInline', attrs: { formula: 'x^2' } }],
  ['Callout Properties', CALLOUT],
])(
  'clicking other text while %s is open leaves the cursor where the click put it',
  async (title, inline) => {
    const intro = 'Opening notes';
    editor = new Editor({
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: intro }] },
          paragraphWith(inline).content[0],
        ],
      },
    });
    renderWithI18n(<Documents shown="notes" />);
    editor.commands.setNodeSelection(intro.length + 3 + 'before '.length);
    await openInlineProperties(title);
    const panel = await screen.findByRole('dialog', { name: title });
    await waitFor(() => expect(panel.checkVisibility()).toBe(true));

    await userEvent.click(screen.getByText(intro));

    await waitFor(() => expect(panel.isConnected).toBe(false));
    await frames(5);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBeLessThanOrEqual(intro.length + 1);
  },
);

test('a click on an inline component opens no properties, and its properties button opens and closes them', async () => {
  editor = new Editor({ extensions: sharedExtensions, content: paragraphWith(CALLOUT) });
  renderWithI18n(<Documents shown="notes" />);
  const widget = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline-widget]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });

  await userEvent.click(widget);
  await frames(10);
  expect(screen.queryByRole('dialog', { name: 'Callout Properties' })).toBeNull();

  const gear = await inlineGear();
  await userEvent.click(gear);
  const panel = await screen.findByRole('dialog', { name: 'Callout Properties' });
  await frames(10);
  expect(panel.isConnected).toBe(true);

  await userEvent.click(gear);
  await waitFor(() => expect(panel.isConnected).toBe(false));
  expect(screen.queryByText('Callout Properties')).toBeNull();
});

test("an inline component's properties left open are open again when its document returns, and stay open", async () => {
  await expectPanelSurvivesParking(
    paragraphWith({
      type: 'jsxInline',
      attrs: {
        componentName: 'Callout',
        sourceRaw: '<Callout type="warning" title="careful" />',
        props: { type: 'warning', title: 'careful' },
      },
    }),
    'Callout Properties',
  );
});

test("clicking an empty image's placeholder while the editor is not focused keeps Image Properties open", async () => {
  editor = new Editor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'jsxComponent',
          attrs: {
            componentName: 'img',
            kind: 'element',
            props: { src: '', alt: '' },
            attributes: [
              { type: 'mdxJsxAttribute', name: 'src', value: '' },
              { type: 'mdxJsxAttribute', name: 'alt', value: '' },
            ],
            sourceRaw: '<img src="" alt="" />',
            sourceDirty: false,
          },
        },
      ],
    },
  });
  renderWithI18n(<Documents shown="notes" />);
  const placeholder = await screen.findByRole('button', { name: 'Add an image' });
  expect(editor.view.hasFocus()).toBe(false);

  await userEvent.click(placeholder);
  const panel = await screen.findByRole('dialog');
  await frames(10);

  expect(panel.isConnected).toBe(true);
  expect(panel).toHaveAttribute('data-open');
  expect(panel.contains(document.activeElement)).toBe(true);
});
