import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { showCloudBrainInDesktopWindow } from '@/lib/cloud-media-window.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { GraphPanel } from './GraphPanel';

const EXTERNAL_URL = 'https://www.youtube.com/watch?v=abc123';
const GRAPH = {
  nodes: [{ key: 'ext-1', kind: 'external', title: 'Kayak Fishing PNW', url: EXTERNAL_URL }],
  links: [],
  truncated: false,
} as const;

function serveGraphFromPageFetch() {
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (brainApiRoute(input) === 'links/graph') return Promise.resolve(Response.json(GRAPH));
    return fetch(input, init);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem('ok-graph-fullscreen-url-nodes-v1');
});

async function expandAndSelectExternal() {
  renderWithI18n(
    <PageListProvider enabled={false}>
      <TooltipProvider>
        <GraphPanel activeDocName="docs/Active" />
      </TooltipProvider>
    </PageListProvider>,
  );

  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  await userEvent.click(screen.getByRole('button', { name: 'Show external URL nodes' }));
  await waitFor(() => {
    act(() => {
      expect(window.__graphHarness?.clickExternal(EXTERNAL_URL)).toBe(true);
    });
  });
}

describe('GraphPanel external links', () => {
  test('Electron host: "Open link" calls okDesktop.shell.openExternal and never window.open', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    showCloudBrainInDesktopWindow().endpoint.answerCloud('brains.links.graph.get', () => GRAPH);
    const shell = window.okDesktop?.shell ?? expect.unreachable('the desktop window has a shell');
    const openExternal = vi.spyOn(shell, 'openExternal').mockResolvedValue(undefined);
    await expandAndSelectExternal();
    expect(document.querySelector('[data-electron-drag]')).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Open link' }));

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(EXTERNAL_URL, { newWindow: true });
    expect(open).not.toHaveBeenCalled();
  });

  test('Web host (no bridge): "Open link" falls back to window.open in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    serveGraphFromPageFetch();
    await expandAndSelectExternal();

    await userEvent.click(screen.getByRole('button', { name: 'Open link' }));

    expect(open).toHaveBeenCalledExactlyOnceWith(EXTERNAL_URL, '_blank', 'noopener,noreferrer');
  });
});
