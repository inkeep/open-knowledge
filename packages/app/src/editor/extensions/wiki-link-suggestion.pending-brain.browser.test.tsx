import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { WikiLink } from './wiki-link';

const brainId = '11111111-2222-4333-8444-555555555555';
const editors: Editor[] = [];

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
  act(() => presentPendingBrain(null));
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('typing a heading link while the Brain is being set up says headings are available when setup finishes, without reporting a failure', async () => {
  const errors = vi.spyOn(console, 'error');
  setBrowserBrainId(brainId);
  bindPendingBrainPrincipal({
    id: 'creator',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  presentPendingBrain(brainId);
  const editor = new Editor({
    content: '<p></p>',
    extensions: [StarterKit, WikiLink.configure({ documentPath: 'index' })],
  });
  editors.push(editor);
  renderWithI18n(<EditorContent editor={editor} />);

  await userEvent.type(editor.view.dom, '[[[[notes#');

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('Available when setup finishes.'),
  );
  expect(document.body.textContent).not.toContain('Failed to load headings');
  expect(errors).not.toHaveBeenCalled();
});
