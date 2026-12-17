import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { LargeFileEditorState } from './LargeFileEditorState';

describe('LargeFileEditorState', () => {
  test('renders the blocked-open copy with formatted sizes', () => {
    const oversizedBytes = 768 * 1024;

    renderWithI18n(
      <LargeFileEditorState
        documentPath="big-note.md"
        size={oversizedBytes}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
      />,
    );

    const status = within(screen.getByRole('status'));
    expect(status.getByRole('heading', { name: /file too large to open/i })).toBeVisible();
    const size = status.getByText(/big-note/);
    expect(size.textContent).toContain('768 KiB');
    expect(size.textContent).toContain('512 KiB');
    expect(status.queryByRole('button', { name: /go back/i })).toBeNull();
  });

  test('two panes showing a large file each label their own heading', () => {
    const { container } = renderWithI18n(
      <>
        <LargeFileEditorState
          documentPath="one.md"
          size={768 * 1024}
          limit={DOCUMENT_OPEN_BYTE_LIMIT}
        />
        <LargeFileEditorState
          documentPath="two.md"
          size={768 * 1024}
          limit={DOCUMENT_OPEN_BYTE_LIMIT}
        />
      </>,
    );

    const statuses = screen.getAllByRole('status');
    expect(statuses).toHaveLength(2);
    for (const status of statuses) {
      const heading = within(status).getByRole('heading');
      expect(heading.id).not.toBe('');
      expect(status.getAttribute('aria-labelledby')).toBe(heading.id);
    }

    const ids = [...container.querySelectorAll('[id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('heading takes focus on mount when there is no back button', () => {
    renderWithI18n(
      <LargeFileEditorState
        documentPath="big-note.md"
        size={768 * 1024}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
      />,
    );

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: /file too large to open/i }),
    );
  });

  test('back button takes focus on mount when it is present', () => {
    renderWithI18n(
      <LargeFileEditorState
        documentPath="big-note.md"
        size={768 * 1024}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
        backNav={{ previousPath: 'small-note.md', onNavigateBack: vi.fn() }}
      />,
    );

    expect(document.activeElement).toBe(screen.getByRole('button', { name: /go back/i }));
  });

  test('go back action routes to the previous document', async () => {
    const onNavigateBack = vi.fn(() => {});
    renderWithI18n(
      <LargeFileEditorState
        documentPath="big-note.md"
        size={768 * 1024}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
        backNav={{ previousPath: 'small-note.md', onNavigateBack }}
      />,
    );

    await page.getByRole('button', { name: /go back/i }).click();

    expect(onNavigateBack).toHaveBeenCalledWith('small-note.md');
  });
});
