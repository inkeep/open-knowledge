import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { DocPanel, type PanelTab } from '@/components/DocPanel';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function renderPanel(activeTab: PanelTab, onActiveTabChange: (tab: PanelTab) => void = () => {}) {
  renderWithI18n(
    <div className="h-[32rem]">
      <DocPanel
        docName="notes"
        isSourceMode={false}
        activeTab={activeTab}
        onActiveTabChange={onActiveTabChange}
      />
    </div>,
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(heldUntilAborted));
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('DocPanel tabs', () => {
  test('the open tab controls the panel it names', async () => {
    renderPanel('timeline');

    const tab = await screen.findByRole('tab', { name: 'Timeline' });
    const panel = screen.getByRole('tabpanel', { name: 'Timeline' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(screen.getByRole('tab', { name: 'Outline' }).getAttribute('aria-selected')).toBe(
      'false',
    );
  });

  test('choosing a tab reports which panel to open', async () => {
    const onActiveTabChange = vi.fn();
    renderPanel('timeline', onActiveTabChange);

    await userEvent.click(await screen.findByRole('tab', { name: 'Outline' }));

    expect(onActiveTabChange).toHaveBeenCalledExactlyOnceWith('outline');
  });

  test('Tab from the open tab moves to the first control in its panel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const metadata = documentMetadataAnswer(input);
        if (metadata !== null) return Promise.resolve(metadata);
        return listsDocumentVersions(input)
          ? Promise.resolve(
              Response.json({ items: [editEntry('a'.repeat(40), 'Alice')], nextCursor: null }),
            )
          : heldUntilAborted(input, init);
      }),
    );
    renderPanel('timeline');
    const entry = await screen.findByTestId('timeline-entry-open');
    screen.getByRole('tab', { name: 'Timeline' }).focus();

    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(entry);
  });
});

describe('DocPanel top bar on desktop', () => {
  test('the empty top bar drags the window while the tabs stay clickable', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { config: { projectKind: 'local' } },
    });
    renderPanel('timeline');

    const tabs = await screen.findByRole('tablist', { name: 'Document panels' });
    const header = tabs.closest<HTMLElement>('[data-doc-panel-header]');
    if (header === null) throw new Error('the tab list sits outside the top bar');
    expect(header.getAttribute('data-electron-drag')).toBe('');
    expect(getComputedStyle(header).getPropertyValue('-webkit-app-region')).toBe('drag');
    expect(getComputedStyle(tabs).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  });
});
