// @vitest-environment jsdom

import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsDocName,
} from '@/test-utils/document-versions-fetch.test-helper';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const DOC_NAME = 'notes/outline-dispatch';
const HEADINGS = [
  { level: 1, text: 'Alpha', slug: 'alpha' },
  { level: 3, text: 'Beta', slug: 'beta' },
  { level: 2, text: 'Gamma', slug: 'gamma' },
];

vi.doMock('@lingui/core/macro', () => ({
  ...actualLinguiMacro,
  t: renderLinguiTemplate,
  msg: renderLinguiTemplate,
}));
vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set<string>([DOC_NAME]) }),
}));
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
}));
vi.doMock('@/hooks/useActiveHeading', () => ({
  useActiveHeading: () => activeSlug,
}));

const { OUTLINE_NAV_BREADCRUMB, OUTLINE_NAV_DISPATCH_BREADCRUMB, OUTLINE_NAV_EVENT, OutlinePanel } =
  await import('./OutlinePanel');

let activeSlug: string | null = null;
let originalFetch: typeof fetch;

describe('outline dispatch breadcrumb', () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    window.history.replaceState(null, '', '/#/notes/outline-dispatch');
    activeSlug = null;
    setBrowserBrainId('project-1');
    publishListedDocuments({ 'notes/outline-dispatch': 'notes/outline-dispatch.md' });
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const lookedUp = documentMetadataAnswer(input);
      if (lookedUp !== null) return lookedUp;
      const headingsOf = headingsDocName(input);
      if (headingsOf !== null) return documentHeadingsAnswer(headingsOf, HEADINGS);
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === '/v1/brains/11111111-1111-4111-8111-111111111111')
        return Response.json({
          projectId: '11111111-1111-4111-8111-111111111111',
          workspaceId: 'workspace',
          alias: 'docs',
        });
      if (url.pathname === '/v1/workspaces')
        return Response.json({
          items: [{ id: 'workspace', alias: 'acme' }],
          nextCursor: null,
        });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    setBrowserBrainId(null);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, 'okDesktop');
  });

  function breadcrumbs(event: string): Array<Record<string, unknown>> {
    return infoSpy.mock.calls.flatMap(([first]) => {
      if (typeof first !== 'string') return [];
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(first) as Record<string, unknown>;
      } catch {
        return [];
      }
      return parsed.event === event ? [parsed] : [];
    });
  }

  async function renderPanel(isSourceMode = false): Promise<void> {
    await act(async () => {
      render(<OutlinePanel docName={DOC_NAME} isSourceMode={isSourceMode} />);
    });
    await screen.findByRole('button', { name: 'Gamma' });
  }

  test('a click records the ordinal, the list it indexed, and the mode', async () => {
    await renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Gamma' }));
    expect(breadcrumbs(OUTLINE_NAV_DISPATCH_BREADCRUMB)).toEqual([
      expect.objectContaining({
        docName: DOC_NAME,
        index: 2,
        mode: 'wysiwyg',
        outlineCount: 3,
        headingLevel: 2,
        activeIndex: -1,
      }),
    ]);
  });

  test('the dispatch is recorded even when no consumer answers it', async () => {
    await renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(breadcrumbs(OUTLINE_NAV_DISPATCH_BREADCRUMB)).toHaveLength(1);
    expect(breadcrumbs(OUTLINE_NAV_BREADCRUMB)).toEqual([]);
  });

  test('source mode is recorded as such, so a silent consumer is attributable', async () => {
    await renderPanel(true);
    await userEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(breadcrumbs(OUTLINE_NAV_DISPATCH_BREADCRUMB)).toEqual([
      expect.objectContaining({ index: 1, mode: 'source', headingLevel: 3 }),
    ]);
  });

  test('the heading depth reaches the line rather than being eaten as a reserved key', async () => {
    await renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Gamma' }));
    const [line] = breadcrumbs(OUTLINE_NAV_DISPATCH_BREADCRUMB);
    expect(line.headingLevel).toBe(2);
    expect('droppedReservedFields' in line).toBe(false);
  });

  test('the marker position rides along, so the panel disagreeing with itself is visible', async () => {
    activeSlug = 'gamma';
    await renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(breadcrumbs(OUTLINE_NAV_DISPATCH_BREADCRUMB)).toEqual([
      expect.objectContaining({ index: 0, activeIndex: 2 }),
    ]);
  });

  test('the dispatched event still carries the detail the consumers read', async () => {
    const seen: unknown[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener(OUTLINE_NAV_EVENT, listener);
    try {
      await renderPanel();
      await userEvent.click(screen.getByRole('button', { name: 'Beta' }));
    } finally {
      window.removeEventListener(OUTLINE_NAV_EVENT, listener);
    }
    expect(seen).toEqual([
      { docName: DOC_NAME, index: 1, slug: 'beta', occurrence: 0, mode: 'wysiwyg' },
    ]);
  });

  test.each([false, true])(
    'explicit navigation writes a managed heading URL without a second hash navigation (source=%s)',
    async (source) => {
      const listener = vi.fn();
      window.addEventListener('hashchange', listener);
      const historyLength = window.history.length;
      try {
        await renderPanel(source);
        await userEvent.click(screen.getByRole('button', { name: 'Beta', exact: true }));
        expect(window.location.hash).toBe('#/notes/outline-dispatch.md#beta');
        expect(window.history.length).toBe(historyLength + 1);
        expect(window.history.state).toMatchObject({ __okHashHistoryEntry: true });
        expect(listener).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', { name: 'Beta', exact: true }));
        expect(window.history.length).toBe(historyLength + 1);
      } finally {
        window.removeEventListener('hashchange', listener);
      }
    },
  );

  test('keyboard copy leaves the current route and navigation selection untouched', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const listener = vi.fn();
    window.addEventListener(OUTLINE_NAV_EVENT, listener);
    try {
      await renderPanel();
      const button = screen.getByRole('button', { name: 'Copy link to Beta' });
      button.focus();
      await user.keyboard('{Enter}');
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          `${window.location.origin}/#/notes/outline-dispatch.md#beta`,
        ),
      );
      expect(window.location.hash).toBe('#/notes/outline-dispatch');
      expect(listener).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
    } finally {
      window.removeEventListener(OUTLINE_NAV_EVENT, listener);
    }
  });

  test('passive active-heading updates leave the URL and history untouched', async () => {
    const historyLength = window.history.length;
    activeSlug = 'gamma';
    await renderPanel();
    expect(window.location.hash).toBe('#/notes/outline-dispatch');
    expect(window.history.length).toBe(historyLength);
  });
});

expectPageListDoublesToConform('usePageList');
