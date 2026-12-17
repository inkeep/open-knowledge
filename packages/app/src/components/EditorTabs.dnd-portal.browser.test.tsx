import { DndContext } from '@dnd-kit/core';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { render, screen } from '@testing-library/react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SidebarProvider } from '@/components/ui/base-sidebar';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { DocumentProvider } from '@/editor/DocumentContext';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { EditorWorkspace } from './EditorWorkspace';
import { PageListProvider } from './PageListContext';

const ANNOUNCEMENTS = '[id^="DndLiveRegion"]';
const INSTRUCTIONS = '[id^="DndDescribedBy"]';

function renderWorkspace() {
  const beneath = globalThis.fetch;
  serveLocalBrainBootstrap();
  const fetchWithBootstrap = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (method === 'GET' && url.pathname === '/v1/brains/local/skills') {
      return Promise.resolve(
        Response.json({
          items: [],
          nextCursor: null,
          etag: null,
          hostAliases: {},
        } satisfies PublicApiOutputs['brains']['skills']['list']),
      );
    }
    return fetchWithBootstrap(input, init);
  });
  onTestFinished(() => {
    vi.stubGlobal('fetch', beneath);
  });
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    __resetServerCapabilitiesStoreForTests();
  });
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
  renderWithI18n(
    <TooltipProvider>
      <SidebarProvider>
        <PageListProvider enabled={false}>
          <ConflictsProvider enabled={false}>
            <DocumentProvider>
              <main className="flex min-w-0 flex-1 flex-col">
                <EditorWorkspace
                  renderHeader={(tabs) => <header>{tabs}</header>}
                  renderPane={() => null}
                />
              </main>
            </DocumentProvider>
          </ConflictsProvider>
        </PageListProvider>
      </SidebarProvider>
    </TooltipProvider>,
  );
  return screen.getByRole('banner');
}

describe('editor tab drag accessibility portal', () => {
  withAppStylesheet();

  test('the New tab button is vertically centered in an empty strip', () => {
    renderWorkspace();
    const button = screen.getByTestId('editor-new-tab-button');
    expect(button).toBeVisible();
    const strip = button.closest('[data-editor-tab-overflow-root]');
    assert.instanceOf(strip, HTMLElement);
    expect(strip).toBeVisible();
    const buttonRect = button.getBoundingClientRect();
    const stripRect = strip.getBoundingClientRect();
    expect(buttonRect.height).toBeGreaterThan(0);
    expect(stripRect.height).toBeGreaterThan(buttonRect.height);
    expect(buttonRect.top - stripRect.top).toBeCloseTo(
      (stripRect.height - buttonRect.height) / 2,
      0,
    );
  });

  test('drag announcements and instructions stay outside the populated tab strip', async () => {
    const header = renderWorkspace();
    await page.getByTestId('editor-new-tab-button').click();
    await expect.element(page.getByRole('button', { name: 'Activate new tab' })).toBeVisible();

    expect(document.body.querySelector(ANNOUNCEMENTS)).toBeInTheDocument();
    expect(document.body.querySelector(INSTRUCTIONS)).toBeInTheDocument();
    expect(header.querySelector(ANNOUNCEMENTS)).toBeNull();
    expect(header.querySelector(INSTRUCTIONS)).toBeNull();
  });

  test('the workspace portals its drag announcements and keyboard instructions to the body', () => {
    renderWorkspace();
    expect(document.body.querySelector(`:scope > ${ANNOUNCEMENTS}`)).toHaveAttribute(
      'aria-live',
      'assertive',
    );
    expect(document.body.querySelector(`:scope > ${INSTRUCTIONS}`)?.textContent).toContain(
      'Press Space to pick up a tab.',
    );
  });

  test('without a portal the drag helpers occupy the strip before its button', () => {
    const { getByTestId } = render(
      <div data-testid="strip">
        <DndContext />
        <button type="button">New tab</button>
      </div>,
    );
    const strip = getByTestId('strip');
    expect(strip.querySelector(ANNOUNCEMENTS)).toBeInTheDocument();
    expect(strip.querySelector(INSTRUCTIONS)).toBeInTheDocument();
    expect(strip.firstElementChild).not.toBe(screen.getByRole('button', { name: 'New tab' }));
  });
});
