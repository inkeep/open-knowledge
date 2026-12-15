import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const toasts = vi.hoisted(() => [] as string[]);

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        toasts.push(renderedMessageText(notice.title));
        return actual.toast.show(notice);
      },
    },
  };
});

const { TextViewer } = await import('./TextViewer.tsx');
const { MermaidFileViewer } = await import('./MermaidFileViewer.tsx');

const textReads: string[] = [];

function answerTextReads(answer: () => Response): typeof globalThis.fetch {
  return ((input: RequestInfo | URL) => {
    const path = assetRoutePath(input);
    if (path === null) return Promise.resolve(new Response('Not found', { status: 404 }));
    textReads.push(path);
    return Promise.resolve(answer());
  }) as typeof globalThis.fetch;
}

function tooLarge(): Response {
  return new Response(new Uint8Array(ASSET_TEXT_MAX_BYTES + 1).fill(0x61));
}

function serverError(): Response {
  return new Response('Service unavailable', { status: 503 });
}

type OpenAssetSpy = ReturnType<typeof vi.fn>;

function installDesktopBridge(): OpenAssetSpy {
  const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    config: {
      apiOrigin: window.location.origin,
      projectKind: 'local' as const,
      capabilities: { localFs: true },
      cloudProject: null,
    },
    shell: { openAsset, revealAsset: vi.fn(async (_: string) => ({ ok: true }) as const) },
  };
  return openAsset;
}

async function findErrorPane(container: HTMLElement, attr: string): Promise<void> {
  await waitFor(() => {
    expect(container.querySelector(`[${attr}-state="error"]`)).not.toBeNull();
  });
}

function openFileControl(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-testid="viewer-open-file"]');
}

describe('viewer error pane — "Open file" handoff', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    textReads.length = 0;
    toasts.length = 0;
    globalThis.fetch = answerTextReads(tooLarge);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    delete (window as unknown as { okDesktop?: unknown }).okDesktop;
  });

  test('web host (no desktop bridge) opens a new tab instead of navigating', async () => {
    const openSpy = vi.fn<typeof window.open>(() => null);
    const originalOpen = window.open;
    window.open = openSpy as unknown as typeof window.open;
    try {
      const { container } = render(
        <TextViewer assetPath="logs/huge.csv" fileName="huge.csv" extension="csv" />,
      );
      await findErrorPane(container, 'data-text-viewer');
      expect(openFileControl(container)?.textContent).toBe('Open file');
      fireEvent.click(openFileControl(container) as HTMLElement);
      await waitFor(() => {
        expect(openSpy).toHaveBeenCalledTimes(1);
      });
      expect(openSpy.mock.calls[0]?.[1]).toBe('_blank');
      const openedUrl = new URL(String(openSpy.mock.calls[0]?.[0] ?? ''), 'http://localhost');
      expect(openedUrl.pathname).toBe('/v1/brains/local/assets/download');
      expect(openedUrl.searchParams.get('path')).toBe('logs/huge.csv');
    } finally {
      window.open = originalOpen;
    }
  });

  test('a transport failure keeps the handoff - nothing refuted the file', async () => {
    installDesktopBridge();
    globalThis.fetch = (() =>
      Promise.reject(new Error('Network error'))) as typeof globalThis.fetch;
    const { container } = render(
      <TextViewer assetPath="logs/huge.csv" fileName="huge.csv" extension="csv" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(openFileControl(container)).not.toBeNull();
  });

  test('loader-backed sources (skill bundles) never offer the handoff', async () => {
    installDesktopBridge();
    const { container } = render(
      <TextViewer
        loadText={async () => ({ ok: false, status: 413 })}
        fileName="script.py"
        extension="py"
      />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(openFileControl(container)).toBeNull();
  });

  test('in a browser, a too-large text file offers no handoff and its message points at none', async () => {
    const { container } = render(
      <MermaidFileViewer assetPath="diagrams/huge.mmd" fileName="huge.mmd" extension="mmd" />,
    );
    await findErrorPane(container, 'data-mermaid-file-viewer');

    expect(textReads).toEqual(['diagrams/huge.mmd']);
    expect(container.textContent).toContain('too large to open in the built-in text editor');
    expect(container.textContent).not.toContain('Use Open file');
    expect(openFileControl(container)).toBeNull();
  });

  test('web fallback that cannot read the text closes the tab and says why', async () => {
    const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
    const originalOpen = window.open;
    window.open = vi.fn(() => tab) as unknown as typeof window.open;
    let answer = serverError;
    globalThis.fetch = answerTextReads(() => answer());
    try {
      const { container } = render(
        <MermaidFileViewer assetPath="diagrams/huge.mmd" fileName="huge.mmd" extension="mmd" />,
      );
      await findErrorPane(container, 'data-mermaid-file-viewer');
      answer = tooLarge;
      fireEvent.click(openFileControl(container) as HTMLElement);
      await waitFor(() => {
        expect(toasts).toEqual(['huge.mmd is too large to open as text in a new tab.']);
      });
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.location.href).toBe('');
    } finally {
      window.open = originalOpen;
    }
  });

  test('web fallback whose tab the browser blocks says why', async () => {
    const originalOpen = window.open;
    window.open = vi.fn(() => null) as unknown as typeof window.open;
    globalThis.fetch = answerTextReads(serverError);
    try {
      const { container } = render(
        <MermaidFileViewer assetPath="diagrams/huge.mmd" fileName="huge.mmd" extension="mmd" />,
      );
      await findErrorPane(container, 'data-mermaid-file-viewer');
      fireEvent.click(openFileControl(container) as HTMLElement);
      await waitFor(() => {
        expect(toasts).toEqual([
          'Your browser blocked the new tab for huge.mmd. Allow pop-ups for this site, then try again.',
        ]);
      });
      expect(textReads).toEqual(['diagrams/huge.mmd']);
    } finally {
      window.open = originalOpen;
    }
  });
});
