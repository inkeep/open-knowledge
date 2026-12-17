import { LinkFidelity, UserMention } from '@inkeep/openknowledge-core';
import type { Messages } from '@lingui/core';
import { cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { i18n } from '@/lib/i18n';
import spanish from '@/locales/es/messages.json';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { __resetMentionDirectoryForTests } from '../mentions/mention-discovery';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { MentionSuggestionExtension } from './mention-suggestion';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries: vi.fn(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
  vi.useRealTimers();
  i18n.activate('en');
  cleanup();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  __resetMentionDirectoryForTests();
  listBrainEntries.mockReset();
});

async function typeInEditor(text: string): Promise<Editor> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 19, 9, 30));
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'plans/alex',
        title: 'Alex plan',
        docExt: '.md',
        size: 10,
        modified: '2026-09-18',
      },
    ]),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const current = new Editor({
    element: host,
    extensions: [StarterKit, UserMention, LinkFidelity, MentionSuggestionExtension],
  });
  editor = current;
  renderWithI18n(createElement(EditorContent, { editor: current }));
  current.commands.focus();
  await expect.poll(() => current.view.hasFocus()).toBe(true);
  await userEvent.keyboard(text);
  return current;
}

function spanishActive(): void {
  i18n.load('es', spanish.messages as unknown as Messages);
  i18n.activate('es');
}

test("choosing Today in the @ menu types today's date", async () => {
  const current = await typeInEditor('@tod');
  await expect.element(page.getByRole('option', { name: /Today.*2026-11-19.*Date/ })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  expect(current.state.doc.textContent).toBe('2026-11-19 ');
});

test('a query that names only a file offers no date', async () => {
  await typeInEditor('@Al');
  await expect.element(page.getByRole('option', { name: /Alex plan.*Files/ })).toBeVisible();
  expect(page.getByRole('option', { name: /Today/ }).query()).toBeNull();
});

test("the date row carries the reader's language and answers to its word for today", async () => {
  spanishActive();
  await typeInEditor('@ho');
  await expect.element(page.getByRole('option', { name: /Hoy.*2026-11-19.*Fecha/ })).toBeVisible();
});

test('@today finds the date row in any language', async () => {
  spanishActive();
  await typeInEditor('@today');
  await expect.element(page.getByRole('option', { name: /Hoy.*2026-11-19/ })).toBeVisible();
});
