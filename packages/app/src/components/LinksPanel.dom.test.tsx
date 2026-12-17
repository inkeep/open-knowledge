import type {
  AssetReferenceRole,
  ForwardLinkAsset,
  ForwardLinkAssetReference,
  ForwardLinksSuccess,
  UnresolvedAssetReason,
} from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { LintNavDetail } from '@/editor/lint-nav';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

const linguiMacroMock = {
  t: renderLinguiTemplate,
  msg: renderLinguiTemplate,
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: renderLinguiTemplate }),
};
vi.doMock('@lingui/core/macro', () => linguiMacroMock);
vi.doMock('@lingui/react/macro', () => linguiMacroMock);

const LINT_NAV_EVENT = 'openknowledge:lint-nav';
vi.doMock('@/editor/lint-nav', () => ({ LINT_NAV_EVENT }));

const rememberedIntents: { documentPath: string; detail: LintNavDetail }[] = [];
vi.doMock('@/editor/source-editor-navigation', () => ({
  rememberPendingSourceNavigation: (
    documentPath: string,
    intent: { kind: string; detail: LintNavDetail },
  ) => {
    rememberedIntents.push({ documentPath, detail: intent.detail });
  },
}));

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');

type FetchResult = { ok: boolean; status: number; body: unknown };

const BACKLINKS_PATH = '/v1/brains/local/links/backlinks';
const FORWARD_LINKS_PATH = '/v1/brains/local/links/forward';

let forwardLinksResult: FetchResult;
let backlinksResult: FetchResult;
const navEvents: LintNavDetail[] = [];

function onNav(e: Event) {
  navEvents.push((e as CustomEvent<LintNavDetail>).detail);
}

function fakeResponse({ ok, status, body }: FetchResult): Response {
  return Response.json(body, { status, headers: ok ? {} : { 'Retry-After': '0' } });
}

function reference(
  role: AssetReferenceRole = 'link',
  line = 3,
  column = 5,
): ForwardLinkAssetReference {
  return { role, line, column };
}

function resolvedAsset(
  path: string,
  references: readonly ForwardLinkAssetReference[] = [reference()],
): ForwardLinkAsset {
  return { kind: 'resolved', target: path, id: `ast_${path}`, path, references: [...references] };
}

function unresolvedAsset(
  target: string,
  reason: UnresolvedAssetReason,
  references: readonly ForwardLinkAssetReference[] = [reference()],
): ForwardLinkAsset {
  return { kind: 'missing', target, reason, references: [...references] };
}

function forwardLinksBody(over: Partial<ForwardLinksSuccess> = {}): ForwardLinksSuccess {
  return { items: [], assets: [], ...over };
}

const EMPTY_BACKLINKS = { items: [], unindexedDocuments: [], unindexedDocumentCount: 0 };

function render(ui: ReactElement) {
  return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

beforeEach(() => {
  rememberedIntents.length = 0;
  navEvents.length = 0;
  window.addEventListener(LINT_NAV_EVENT, onNav);
  forwardLinksResult = { ok: true, status: 200, body: forwardLinksBody() };
  backlinksResult = { ok: true, status: 200, body: EMPTY_BACKLINKS };
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.searchParams.get('path') === 'notes.md') {
      if (url.pathname === FORWARD_LINKS_PATH) return fakeResponse(forwardLinksResult);
      if (url.pathname === BACKLINKS_PATH) return fakeResponse(backlinksResult);
    }
    return fakeResponse({ ok: false, status: 404, body: null });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  window.removeEventListener(LINT_NAV_EVENT, onNav);
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('LinksPanel Assets section', () => {
  test('renders local files apart from Outgoing and Backlinks', async () => {
    forwardLinksResult.body = forwardLinksBody({
      items: [{ kind: 'external', url: 'https://example.com', title: 'https://example.com' }],
      assets: [
        resolvedAsset('assets/data.csv'),
        resolvedAsset('assets/logo.png', [reference('image')]),
      ],
    });
    render(<LinksPanel documentPath="notes.md" />);

    expect(await screen.findByText('Assets')).toBeTruthy();
    expect(screen.getByText('Outgoing')).toBeTruthy();
    expect(screen.getByText('Backlinks')).toBeTruthy();

    expect(
      await screen.findByRole('button', { name: 'File assets/data.csv, line 4. Go to reference.' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Image assets/logo.png, line 4. Go to reference.' }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /example\.com/ })).toBeTruthy();
  });

  test('identifies file vs image and shows a non-color missing status as text', async () => {
    forwardLinksResult.body = forwardLinksBody({
      assets: [unresolvedAsset('assets/missing.png', 'no_such_asset', [reference('image')])],
    });
    render(<LinksPanel documentPath="notes.md" />);

    expect(await screen.findByText('Missing')).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Missing image assets/missing.png, line 4. Go to reference.',
      }),
    ).toBeTruthy();
  });

  test('an excluded file shows an Excluded status instead of Missing (PRD-8896)', async () => {
    forwardLinksResult.body = forwardLinksBody({
      assets: [unresolvedAsset('ignored/ig.png', 'excluded', [reference('image')])],
    });
    render(<LinksPanel documentPath="notes.md" />);

    expect(await screen.findByText('Excluded')).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Excluded image ignored/ig.png, line 4. Go to reference.',
      }),
    ).toBeTruthy();
    expect(screen.queryByText('Missing')).toBeNull();
  });

  test('a missing row navigates to its authored occurrence and offers no recovery action', async () => {
    forwardLinksResult.body = forwardLinksBody({
      assets: [unresolvedAsset('assets/missing.csv', 'no_such_asset', [reference('link', 7, 2)])],
    });
    render(<LinksPanel documentPath="notes.md" />);

    const row = await screen.findByRole('button', {
      name: 'Missing file assets/missing.csv, line 8. Go to reference.',
    });
    expect(row.tagName).toBe('BUTTON');
    fireEvent.click(row);

    expect(navEvents).toEqual([{ documentPath: 'notes.md', line: 8, column: 3 }]);
    expect(rememberedIntents).toEqual([
      { documentPath: 'notes.md', detail: { documentPath: 'notes.md', line: 8, column: 3 } },
    ]);

    expect(screen.queryByRole('button', { name: /create/i })).toBeNull();
    expect(screen.queryByText(/create/i)).toBeNull();
  });

  test('shows an empty state when the document references no local files', async () => {
    forwardLinksResult.body = forwardLinksBody({ assets: [] });
    render(<LinksPanel documentPath="notes.md" />);
    expect(await screen.findByText('This page references no assets.')).toBeTruthy();
  });

  test('surfaces a transport failure in the section', async () => {
    forwardLinksResult = {
      ok: false,
      status: 503,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Local file index is not ready',
      },
    };
    render(<LinksPanel documentPath="notes.md" />);
    expect((await screen.findAllByText('Local file index is not ready')).length).toBeGreaterThan(0);
  });

  test('a failed section drops its count while a healthy sibling keeps one', async () => {
    backlinksResult = {
      ok: false,
      status: 503,
      body: { code: 'SERVICE_UNAVAILABLE', message: 'Backlink index is not ready' },
    };
    render(<LinksPanel documentPath="notes.md" />);
    await screen.findByText('Backlink index is not ready');

    const countFor = (title: string) =>
      screen.getByText(title).closest('button')?.querySelector('[data-slot="panel-count"]') ?? null;
    expect(countFor('Backlinks')).toBeNull();
    expect(countFor('Outgoing')?.textContent).toBe('0');
  });

  test('a section whose fetch failed shows no count beside its error', async () => {
    forwardLinksResult = {
      ok: false,
      status: 503,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Local file index is not ready',
      },
    };
    render(<LinksPanel documentPath="notes.md" />);
    await screen.findAllByText('Local file index is not ready');
    await screen.findByText('No pages link here yet.');

    const countFor = (title: string) =>
      screen.getByText(title).closest('button')?.querySelector('[data-slot="panel-count"]') ?? null;
    expect(countFor('Backlinks')?.textContent).toBe('0');
    expect(countFor('Outgoing')).toBeNull();
    expect(countFor('Assets')).toBeNull();
  });

  test('a resolved row carries no status badge and stays keyboard-focusable', async () => {
    forwardLinksResult.body = forwardLinksBody({
      assets: [resolvedAsset('assets/ok.csv')],
    });
    render(<LinksPanel documentPath="notes.md" />);

    const row = await screen.findByRole('button', {
      name: 'File assets/ok.csv, line 4. Go to reference.',
    });
    expect(row.tagName).toBe('BUTTON');
    expect(row.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText('Missing')).toBeNull();
    expect(screen.queryByText('Unresolvable')).toBeNull();
  });
});

describe('LinksPanel when the tab is resumed', () => {
  function linkRequests(): string[] {
    return vi
      .mocked(global.fetch)
      .mock.calls.map(([input]) => new URL(String(input)).pathname)
      .filter((path) => path === BACKLINKS_PATH || path === FORWARD_LINKS_PATH);
  }

  function switchAwayAndBack(): void {
    for (const state of ['hidden', 'visible'] as const) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    }
    window.dispatchEvent(new Event('focus'));
  }

  async function mountLoaded(): Promise<number> {
    render(<LinksPanel documentPath="notes.md" />);
    expect(await screen.findByText('Backlinks')).toBeTruthy();
    await vi.waitFor(() => expect(linkRequests()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const loadedAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(loadedAt + 60_000);
    return linkRequests().length;
  }

  test('while the system socket stays live, tab switches never refetch backlinks or outgoing links', async () => {
    const { bindSystemChannel } = await import('@/lib/system-channel-liveness');
    const channel = bindSystemChannel(() => true);
    channel.live();
    const loaded = await mountLoaded();

    switchAwayAndBack();
    switchAwayAndBack();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(linkRequests()).toHaveLength(loaded);
    channel.release();
  });

  test('without a system socket a tab switch refetches stale links, as before', async () => {
    const loaded = await mountLoaded();

    switchAwayAndBack();

    await vi.waitFor(() => expect(linkRequests()).toHaveLength(loaded + 2));
  });
});

expectPageListDoublesToConform('usePageList');
