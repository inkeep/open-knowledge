import type { Language } from '@codemirror/language';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextViewer } from './TextViewer';

const languageLoads = vi.hoisted(() => ({
  pending: [] as PromiseWithResolvers<Language | null>[],
}));

vi.mock('./text-viewer-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./text-viewer-languages')>()),
  loadCodeHighlightForExtension: () => {
    const load = Promise.withResolvers<Language | null>();
    languageLoads.pending.push(load);
    return load.promise;
  },
}));

afterEach(() => {
  cleanup();
  languageLoads.pending.length = 0;
});

function lastLanguageLoad(): PromiseWithResolvers<Language | null> {
  const load = languageLoads.pending.at(-1);
  if (load === undefined) throw new Error('no language load started');
  return load;
}

test('the text viewer says loaded only once its editor exists, and again only after a new file mounts its editor', async () => {
  const loadText = async () => ({ ok: true as const, text: 'Every word is still here.' });
  const { container, rerender } = renderWithI18n(
    <TextViewer loadText={loadText} fileName="notes.txt" extension="txt" />,
  );

  await waitFor(() => expect(languageLoads.pending).toHaveLength(1));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('[data-text-viewer-state="loading"]')).not.toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => lastLanguageLoad().resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
  expect(container.querySelector('.cm-content')?.textContent).toContain(
    'Every word is still here.',
  );

  rerender(<TextViewer loadText={loadText} fileName="other.txt" extension="txt" />);
  await waitFor(() => expect(languageLoads.pending).toHaveLength(2));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => lastLanguageLoad().resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
});

test('a language load for a file the viewer has left does not report the new file loaded when it resolves late', async () => {
  const loadText = async () => ({ ok: true as const, text: 'Every word is still here.' });
  const { container, rerender } = renderWithI18n(
    <TextViewer loadText={loadText} fileName="first.txt" extension="txt" />,
  );
  await waitFor(() => expect(languageLoads.pending).toHaveLength(1));
  const leftBehind = lastLanguageLoad();

  rerender(<TextViewer loadText={loadText} fileName="second.txt" extension="txt" />);
  await waitFor(() => expect(languageLoads.pending).toHaveLength(2));
  const current = lastLanguageLoad();

  await act(async () => leftBehind.resolve(null));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('[data-text-viewer-state="loading"]')).not.toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => current.resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
  expect(container.querySelectorAll('.cm-content')).toHaveLength(1);
});
