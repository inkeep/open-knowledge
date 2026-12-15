import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { inSearchProvider } from '@/settings/search/settings-search-scope.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SettingsSearchResultsPage } from './SettingsSearch';
import { ShellLoadError } from './ShellLoadError';

afterEach(cleanup);

test('a failed read outside the results, such as a page kept mounted under them, does not hold back "No settings match"', async () => {
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      {inSearchProvider(
        'qqzz',
        <>
          <div hidden>
            <ShellLoadError message="Storage couldn't be loaded." onRetry={() => {}} />
          </div>
          <SettingsSearchResultsPage>{null}</SettingsSearchResultsPage>
        </>,
      )}
    </QueryClientProvider>,
  );

  expect(await screen.findByText('No settings match "qqzz"')).toBeVisible();
});

test('a failed read in the results outside any page, such as a brain whose settings could not be read, holds back "No settings match"', async () => {
  renderWithI18n(
    inSearchProvider(
      'qqzz',
      <SettingsSearchResultsPage>
        <ShellLoadError message="Handbook couldn't be loaded." onRetry={() => {}} />
      </SettingsSearchResultsPage>,
    ),
  );

  expect(await screen.findByText("Handbook couldn't be loaded.")).toBeVisible();
  expect(screen.queryByText(/No settings match/)).toBeNull();
});
