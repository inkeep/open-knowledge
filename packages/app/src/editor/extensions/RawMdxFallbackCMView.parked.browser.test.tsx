import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { EditorContent } from '@/editor/EditorContent';
import { ParkingActivity } from '@/lib/activity-park';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { RawMdxFallback } from './raw-mdx-fallback';

const editorLoad = vi.hoisted(() => Promise.withResolvers<void>());

vi.mock(import('./RawMdxFallbackCMView'), async (importOriginal) => {
  const actual = await importOriginal();
  const { createElement, use } = await import('react');
  return {
    ...actual,
    RawMdxFallbackView: (props: Parameters<typeof actual.RawMdxFallbackView>[0]) => {
      use(editorLoad.promise);
      return createElement(actual.RawMdxFallbackView, props);
    },
  };
});

test('keeps the first keystroke after returning to a raw editor that loaded while parked', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
    return Response.json({}, { status: 404 });
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  const original = 'Original raw source.';
  const reason = 'Parse failed';
  const editor = new Editor({
    extensions: [StarterKit, RawMdxFallback],
    content: {
      type: 'doc',
      content: [
        {
          type: 'rawMdxFallback',
          attrs: { reason },
          content: [{ type: 'text', text: original }],
        },
      ],
    },
  });
  onTestFinished(() => {
    editorLoad.resolve();
    cleanup();
    editor.destroy();
  });

  const settings = { 'editor.wordWrap': false };
  const shell = (visible: boolean) => (
    <PersonalSettingsTestProvider settings={settings}>
      <ParkingActivity visible={visible}>
        <EditorContent editor={editor} />
      </ParkingActivity>
    </PersonalSettingsTestProvider>
  );
  const { rerender } = render(shell(true));
  const source = page.getByRole('textbox', { name: new RegExp(reason) });
  await source.click();
  const textarea = source.element();
  expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
  expect(document.activeElement).toBe(textarea);
  await userEvent.keyboard('{End}');
  expect(textarea).toHaveProperty('selectionStart', original.length);
  expect(textarea).toHaveProperty('selectionEnd', original.length);

  const editorDom = editor.view.dom;
  rerender(shell(false));
  expect(editorDom.isConnected).toBe(false);
  expect(document.activeElement).toBe(document.body);
  await act(async () => {
    editorLoad.resolve();
  });
  await waitFor(
    () => {
      expect(editorDom.querySelector('.raw-mdx-fallback-cm')).not.toBeNull();
    },
    { container: editorDom },
  );
  expect(editorDom.isConnected).toBe(false);

  rerender(shell(true));
  expect(editorDom.isConnected).toBe(true);
  expect(source.element()).not.toBeInstanceOf(HTMLTextAreaElement);
  await userEvent.keyboard('!');
  await expect.poll(() => editor.state.doc.textContent).toBe(`${original}!`);
});
