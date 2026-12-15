import { screen } from '@testing-library/react';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { setCommentsAvailable } from '@/comments/provider';
import { PageListProvider } from '@/components/PageListContext';
import { TextWidget } from '@/components/PropertyWidgets';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ComposerMentionInput } from '@/editor/ComposerMentionInput';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  getFindReplaceState,
  TiptapFindReplace,
} from '../find-replace/tiptap-find-replace-extension';
import { BubbleMenuBar } from './BubbleMenuBar';

const selectedText = 'Selection focus witness';
const otherParagraph = 'Another passage.';
const editorLabel = 'Document content';
const composerLabel = 'Message assistant';

type FocusDestination = 'composer' | 'properties';

function DocumentWithToolbar({
  destination = 'composer',
  showToolbar = true,
  onEditor,
}: {
  destination?: FocusDestination;
  showToolbar?: boolean;
  onEditor?: (editor: Editor) => void;
}) {
  const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
  const editor = useEditor({
    extensions: [StarterKit],
    content: `<p>${selectedText}</p><p>Some intervening text.</p><p>Another line of text.</p><p>${otherParagraph}</p>`,
    immediatelyRender: true,
    editorProps: { attributes: { role: 'textbox', 'aria-label': editorLabel } },
    onCreate: ({ editor }) => {
      setMountedEditor(editor);
      onEditor?.(editor);
    },
  });

  return (
    <PageListProvider enabled={false}>
      <TooltipProvider>
        <div className="grid grid-cols-2 gap-8 p-12">
          <EditorContent editor={editor} />
          {destination === 'properties' ? (
            <TextWidget keyName="description" value="Synthetic property" onCommit={() => {}} />
          ) : (
            <ComposerMentionInput
              ariaLabel={composerLabel}
              onEmptyChange={() => {}}
              onSubmit={() => {}}
              attachmentDrop={{ kind: 'host' }}
            />
          )}
        </div>
        {showToolbar && mountedEditor && <BubbleMenuBar editor={mountedEditor} />}
      </TooltipProvider>
    </PageListProvider>
  );
}

function toolbarIsVisible(toolbar: Locator): boolean {
  return (
    toolbar.query()?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true
  );
}

async function showFormattingToolbar(destination: FocusDestination = 'composer') {
  await page.viewport(1000, 800);
  renderWithI18n(<DocumentWithToolbar destination={destination} />);
  return selectFormattingText();
}

async function selectFormattingText() {
  await userEvent.tripleClick(await screen.findByText(selectedText));
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
  const toolbar = page.getByTestId('bubble-menu-bar');
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(true);
  return toolbar;
}

test('typing at a caret skips formatting queries and selecting text restores the current block type', async ({
  onTestFinished,
}) => {
  await page.viewport(1000, 800);
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(<DocumentWithToolbar onEditor={ready.resolve} />);
  const editor = await ready.promise;
  const toolbar = await selectFormattingText();
  await userEvent.keyboard('{ArrowLeft}');
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(false);
  expect(editor.state.selection.empty).toBe(true);

  const active = vi.spyOn(editor, 'isActive');
  onTestFinished(() => active.mockRestore());
  editor.view.dispatch(editor.state.tr.insertText('New '));
  expect(editor.state.doc.firstChild?.textContent).toBe(`New ${selectedText}`);
  expect(active).not.toHaveBeenCalledWith('heading', expect.anything());
  expect(active).not.toHaveBeenCalledWith('strong');

  editor.commands.setHeading({ level: 2 });
  active.mockClear();
  await userEvent.tripleClick(await screen.findByText(`New ${selectedText}`));
  await expect.element(toolbar.getByRole('button', { name: 'Heading 2' })).toBeVisible();
  await expect.element(toolbar.getByRole('button', { name: 'bold' })).toBeVisible();
  expect(active).toHaveBeenCalledWith('heading', { level: 2 });
  expect(active).toHaveBeenCalledWith('strong');
});

test('hides the visible formatting toolbar when the ACP composer receives focus', async () => {
  const toolbar = await showFormattingToolbar();
  const composer = page.getByRole('textbox', { name: composerLabel });
  await composer.click();
  await expect.element(composer).toHaveFocus();
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(false);
});

test('keeps the formatting toolbar available while using its block type menu', async () => {
  const toolbar = await showFormattingToolbar();
  await toolbar.getByRole('button', { name: 'Text' }).click();
  const menu = await screen.findByRole('menu');
  await expect.poll(() => menu.contains(document.activeElement)).toBe(true);
  await expect.element(toolbar).toBeVisible();
  await page.getByRole('menuitem', { name: 'Heading 2' }).click();
  await expect.element(page.getByRole('heading', { name: selectedText, level: 2 })).toBeVisible();
});

test('keeps the formatting toolbar visible while its link field has focus', async () => {
  const toolbar = await showFormattingToolbar();
  await toolbar.getByRole('button', { name: 'Insert link' }).click();
  const linkUrl = page.getByRole('combobox', { name: 'Link URL' });
  await expect.element(linkUrl).toHaveFocus();
  await expect.element(toolbar).toBeVisible();
});

function HeldDocumentWithFind({ onEditor }: { onEditor: (editor: Editor) => void }) {
  const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
  const editor = useEditor({
    extensions: [StarterKit, TiptapFindReplace],
    content: `<p>${selectedText}</p><p>${otherParagraph}</p>`,
    editable: false,
    immediatelyRender: true,
    editorProps: { attributes: { role: 'textbox', 'aria-label': editorLabel } },
    onCreate: ({ editor }) => {
      setMountedEditor(editor);
      onEditor(editor);
    },
  });

  return (
    <TooltipProvider>
      <div className="p-12">
        <EditorContent editor={editor} />
      </div>
      {mountedEditor && <BubbleMenuBar editor={mountedEditor} commentOnly />}
    </TooltipProvider>
  );
}

test('shows the Comment-only toolbar for a selection while a find query is active', async ({
  onTestFinished,
}) => {
  setCommentsAvailable(true);
  onTestFinished(() => setCommentsAvailable(false));
  await page.viewport(1000, 800);
  const editorReady = Promise.withResolvers<Editor>();
  renderWithI18n(<HeldDocumentWithFind onEditor={editorReady.resolve} />);
  const editor = await editorReady.promise;

  editor.commands.setFindQuery('passage');
  await expect.element(page.getByText('passage', { exact: true })).toHaveClass('ok-find-match');

  await userEvent.tripleClick(await screen.findByText(selectedText));
  await expect.poll(() => window.getSelection()?.toString().trim()).toBe(selectedText);
  const toolbar = page.getByTestId('bubble-menu-bar');
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(true);
  await expect.element(toolbar.getByRole('button', { name: 'Comment' })).toBeVisible();
  expect(getFindReplaceState(editor.state).query).toBe('passage');
});

async function openLinkField(toolbar: Locator) {
  await toolbar.getByRole('button', { name: 'Insert link' }).click();
  const linkUrl = page.getByRole('combobox', { name: 'Link URL' });
  await expect.element(linkUrl).toHaveFocus();
  return linkUrl;
}

async function typeLinkDraft(toolbar: Locator) {
  const url = 'https://example.test/link-draft';
  const linkUrl = await openLinkField(toolbar);
  await linkUrl.fill(url);
  await expect.element(linkUrl).toHaveValue(url);
}

async function collapseSelection() {
  await page.getByText(otherParagraph).click();
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
  await expect.poll(() => window.getSelection()?.isCollapsed).toBe(true);
}

test('discards an unsubmitted link when focus moves to the ACP composer', async ({
  onTestFinished,
}) => {
  const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
  onTestFinished(() => clipboard.mockRestore());
  const toolbar = await showFormattingToolbar();
  await typeLinkDraft(toolbar);

  await expectDismissedLinkDraft(toolbar, page.getByRole('textbox', { name: composerLabel }));
});

test('discards an unsubmitted link when focus moves to a Properties field', async ({
  onTestFinished,
}) => {
  const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
  onTestFinished(() => clipboard.mockRestore());
  const toolbar = await showFormattingToolbar('properties');
  await typeLinkDraft(toolbar);

  await expectDismissedLinkDraft(toolbar, page.getByTestId('text-widget'));
});

async function expectDismissedLinkDraft(toolbar: Locator, destination: Locator) {
  await destination.click();
  await expect.element(destination).toHaveFocus();
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(false);

  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
  await expect.poll(() => window.getSelection()?.toString().trim()).toBe(selectedText);

  await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
  await expect.poll(() => window.getSelection()?.toString()).toBe(selectedText.slice(0, -1));
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(true);
  await expect.element(toolbar.getByRole('button', { name: 'Insert link' })).toBeVisible();
  await expect.element(await openLinkField(toolbar)).toHaveValue('');
}

test('discards an unsubmitted link when the document selection collapses', async ({
  onTestFinished,
}) => {
  const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
  onTestFinished(() => clipboard.mockRestore());
  const toolbar = await showFormattingToolbar();
  await typeLinkDraft(toolbar);

  await collapseSelection();
  await expect.poll(() => toolbarIsVisible(toolbar)).toBe(false);
  await selectFormattingText();
  await expect.element(await openLinkField(toolbar)).toHaveValue('');
});

test('opens Link URL after a pending update from a replaced toolbar', async ({
  onTestFinished,
}) => {
  await page.viewport(1000, 800);
  const result = renderWithI18n(<DocumentWithToolbar />);
  const toolbar = await selectFormattingText();
  const oldToolbar = toolbar.element();
  const editor = page.getByRole('textbox', { name: editorLabel });
  const editorElement = editor.element();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    oldToolbar.remove();
  });
  await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
  expect(window.getSelection()?.toString()).toBe(selectedText.slice(0, -1));

  result.rerender(<DocumentWithToolbar showToolbar={false} />);
  expect(oldToolbar.isConnected).toBe(false);
  result.rerender(<DocumentWithToolbar />);
  expect(editor.element()).toBe(editorElement);

  await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
  expect(window.getSelection()?.toString()).toBe(selectedText.slice(0, -2));
  expect(oldToolbar.isConnected).toBe(false);
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  expect(oldToolbar.isConnected).toBe(true);

  const insertLink = page.getByRole('button', { name: 'Insert link' });
  await expect.element(insertLink).toBeVisible();
  await insertLink.click();
  await expect.element(page.getByRole('combobox', { name: 'Link URL' })).toHaveFocus();
});
