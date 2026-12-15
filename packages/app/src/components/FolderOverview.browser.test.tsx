import type { Messages } from '@lingui/core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { i18n } from '@/lib/i18n';
import french from '@/locales/fr/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const MODIFIED = '2024-03-05T12:00:00.000Z';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(['guides/setup']),
      pageMeta: new Map([['guides/setup', { size: 10, modified: MODIFIED }]]),
    }),
}));

const { FolderOverview } = await import('./FolderOverview');

afterEach(() => {
  cleanup();
  i18n.activate('en');
});

describe('Modified column', () => {
  test('a date older than a month is written in the selected app language', async () => {
    i18n.load('fr', french.messages as unknown as Messages);
    i18n.activate('fr');
    const expected = new Intl.DateTimeFormat('fr', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(MODIFIED));
    expect(expected).not.toBe(
      new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date(MODIFIED)),
    );

    renderWithI18n(<FolderOverview folderPath="guides" />);

    expect(await screen.findByText(expected)).not.toBeNull();
  });
});
