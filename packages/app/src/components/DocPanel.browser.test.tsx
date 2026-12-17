import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { DocPanel, type PanelTab } from './DocPanel';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

withAppStylesheet();

function renderPanel(activeTab: PanelTab) {
  return renderWithI18n(
    <PageListProvider enabled={false}>
      <TooltipProvider>
        <div className="flex h-8 flex-col">
          <DocPanel
            documentPath="notes.md"
            isSourceMode={false}
            activeTab={activeTab}
            onActiveTabChange={() => {}}
          />
        </div>
      </TooltipProvider>
    </PageListProvider>,
  );
}

afterEach(() => {
  cleanup();
  __resetCommentsAvailabilityForTests();
  __resetServerCapabilitiesStoreForTests();
});

describe('DocPanel tab gating', () => {
  test('a project without server comments drops the Comments tab', () => {
    setCommentsAvailable(false);
    renderPanel('outline');

    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Comments' })).toBeNull();
  });

  test('a server that advertises no link graph drops Links and Graph', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    renderPanel('graph');

    expect(screen.queryByRole('tab', { name: 'Links' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Graph' })).toBeNull();
    const panel = screen.getByRole('tabpanel', { name: 'Outline' });
    expect(within(panel).getByRole('heading', { name: 'Outline' })).toBeTruthy();
  });
});

test('the icon row is a 44px top bar with no hairline under it', () => {
  renderPanel('outline');

  const tabs = screen.getByRole('tablist', { name: 'Document panels' });
  const header = tabs.closest<HTMLElement>('[data-doc-panel-header]');
  if (header === null) throw new Error('The tab list sits outside the top bar');

  const style = getComputedStyle(header);
  expect(header.getBoundingClientRect().height).toBe(44);
  expect(style.flexShrink).toBe('0');
  expect(style.boxShadow).toBe('none');
  expect(style.borderBottomWidth).toBe('0px');
  expect(style.getPropertyValue('-webkit-app-region')).toBe('none');
  expect(style.paddingInlineStart).toBe(style.paddingInlineEnd);
  expect(within(header).getByRole('tab', { name: 'Outline' })).toBeTruthy();
});
