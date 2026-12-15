import { RouterProvider } from '@tanstack/react-router';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type SettingsSearch, useSettingsSearch } from '@/settings/search/settings-search';
import { searchProviderRouter } from '@/settings/search/settings-search-scope.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SettingsSearchResultsPage } from './SettingsSearch';

afterEach(cleanup);

test('a result link whose page holds its navigation back keeps the search through later router loads, until that navigation starts', async () => {
  const seen: { search: SettingsSearch | null } = { search: null };
  function SeenSearch() {
    const search = useSettingsSearch();
    useLayoutEffect(() => {
      seen.search = search;
    }, [search]);
    return null;
  }
  const router = searchProviderRouter(
    'storage',
    <>
      <SeenSearch />
      <SettingsSearchResultsPage>
        <a href="/elsewhere" onClick={(event) => event.preventDefault()}>
          Manage
        </a>
      </SettingsSearchResultsPage>
    </>,
  );
  const loads: string[] = [];
  onTestFinished(
    router.subscribe('onBeforeNavigate', ({ toLocation }) => loads.push(toLocation.pathname)),
  );
  renderWithI18n(<RouterProvider router={router} />);
  const link = await screen.findByRole('link', { name: 'Manage' });
  await waitFor(() => expect(seen.search?.query()).toBe('storage'));

  await userEvent.click(link);
  expect(seen.search?.query()).toBe('storage');

  loads.length = 0;
  await router.invalidate();
  expect(loads).toEqual(['/']);
  expect(seen.search?.query()).toBe('storage');

  await router.navigate({ href: '/elsewhere' });
  expect(loads).toEqual(['/', '/elsewhere']);
  expect(seen.search?.query()).toBe('');
});
