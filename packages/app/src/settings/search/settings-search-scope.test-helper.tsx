import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { type ReactElement, type ReactNode, useLayoutEffect } from 'react';
import type { SettingsSection } from '@/cloud-web/settings-sections';
import {
  SettingsSearchPage,
  SettingsSearchProvider,
  SettingsSearchResults,
  useSettingsSearch,
} from './settings-search';

function SearchQuery({ query }: { readonly query: string }) {
  const store = useSettingsSearch();
  useLayoutEffect(() => store?.setQuery(query), [store, query]);
  return null;
}

function SearchingFor({
  query,
  children,
}: {
  readonly query: string;
  readonly children: ReactNode;
}) {
  return (
    <SettingsSearchProvider active>
      <SearchQuery query={query} />
      {children}
    </SettingsSearchProvider>
  );
}

function memoryRouter(ui: ReactNode) {
  return createRouter({
    routeTree: createRootRoute({ component: () => ui }),
    history: createMemoryHistory(),
  });
}

export function SettingsSearchScope({
  query,
  section,
  children,
}: {
  readonly query: string;
  readonly section: SettingsSection;
  readonly children: ReactNode;
}) {
  return (
    <SearchingFor query={query}>
      <SettingsSearchResults>
        <SettingsSearchPage
          section={section}
          meta={{ level: 'Level', label: section.id, open: () => {}, link: <span /> }}
        >
          {children}
        </SettingsSearchPage>
      </SettingsSearchResults>
    </SearchingFor>
  );
}

export function searchProviderRouter(query: string, ui: ReactNode) {
  return memoryRouter(<SearchingFor query={query}>{ui}</SearchingFor>);
}

export function inSearchProvider(query: string, ui: ReactNode): ReactElement {
  return <RouterProvider router={searchProviderRouter(query, ui)} />;
}

export function inSettingsSearch(
  query: string,
  section: SettingsSection,
  ui: ReactNode,
): ReactElement {
  return (
    <RouterProvider
      router={memoryRouter(
        <SettingsSearchScope query={query} section={section}>
          {ui}
        </SettingsSearchScope>,
      )}
    />
  );
}
