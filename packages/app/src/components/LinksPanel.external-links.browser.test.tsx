import { CloudServerSchema, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { LINT_NAV_EVENT } from '@/editor/lint-nav';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const pageListState = vi.hoisted(() => ({ current: null as PageList | null }));

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListState.current ?? pageListDouble({ pages: new Set(['notes.md']) }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');

const MAIL = 'mailto:team@example.com';
const PAGE = 'https://app.openknowledge.com/acme/team-wiki/~/plan';

let opened: unknown[][];
let linked: string;
let forwardItems: readonly unknown[] | null;
let forwardAssets: readonly unknown[] | undefined;
let createdPath: string;

beforeEach(() => {
  opened = [];
  linked = MAIL;
  forwardItems = null;
  forwardAssets = [];
  createdPath = '';
  pageListState.current = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'brain:createPage') return Response.json({ documentPath: createdPath });
      switch (brainApiRoute(input)) {
        case 'links/forward':
          return Response.json({
            items: forwardItems ?? [{ kind: 'external', url: linked, title: linked }],
            assets: forwardAssets,
          });
        case 'links/backlinks':
          return Response.json({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 });
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

function stubDesktopBridge(): void {
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (...call: unknown[]) => {
        opened.push(call);
      },
    },
  });
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

test('a click and a middle click on a mail link in the Links panel hand its address to the desktop bridge', async () => {
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );
  const link = await screen.findByRole('link', {
    name: `${MAIL} (opens in a new tab or window)`,
  });
  stubDesktopBridge();

  expect(fireEvent.click(link)).toBe(false);
  expect(
    fireEvent(link, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(opened.map(([url]) => url)).toEqual([MAIL, MAIL]);
});

test('a link to another app in the Links panel shows its address without offering to open it', async () => {
  linked = 'cursor://example/notes';
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );

  const row = await screen.findByRole('button', { name: 'cursor://example/notes' });
  expect(row).toBeDisabled();
  expect(screen.queryByRole('link')).toBeNull();
});

test('a labelled link to another app in the Links panel shows its address under the label without offering to open it', async () => {
  forwardItems = [{ kind: 'external', url: 'cursor://example/notes', title: 'Release notes' }];
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );

  const row = await screen.findByRole('button', { name: 'Release notes' });
  expect(row).toBeDisabled();
  expect(screen.getByText('cursor://example/notes')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
});

test('a JetBrains navigation link in the Links panel stays a link that opens in a new tab or window', async () => {
  linked = 'jetbrains://idea/navigate/reference?project=example&path=src/Main.java';
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );

  const link = await screen.findByRole('link', {
    name: `${linked} (opens in a new tab or window)`,
  });
  expect(link).toBeVisible();
  expect(link).toHaveAttribute('href', linked);
  expect(link).toHaveAttribute('target', '_blank');
});

test('a click on the web address of a brain page in the Links panel asks the desktop app for a new window', async () => {
  linked = PAGE;
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );
  const link = await screen.findByRole('link', {
    name: `${PAGE} (opens in a new tab or window)`,
  });
  stubDesktopBridge();

  expect(fireEvent.click(link)).toBe(false);
  expect(opened).toEqual([[PAGE, { newWindow: true }]]);
});

test('a click on a file of the local brain in the Links panel leaves the file to the app, also when its address looks like a brain page', async () => {
  const server = 'http://127.0.0.1:5200';
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server,
  });
  linked = `${server}/acme/wiki/~/plan.pdf`;
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );
  const link = await screen.findByRole('link', {
    name: `${linked} (opens in its default app or shows it in its folder)`,
  });
  stubDesktopBridge();

  expect(fireEvent.click(link)).toBe(true);
  expect(opened).toEqual([]);
});

test.each([
  [
    'desktop',
    "This version of OpenKnowledge can't show these links. Update the app, then try again.",
  ],
  [
    'web',
    "This version of OpenKnowledge can't show these links. Reload the page to get the latest version.",
  ],
])(
  'Outgoing distinguishes unsupported links from a page with no links on %s',
  async (host, message) => {
    if (host === 'desktop') {
      stubDesktopBridge();
      installClients(
        createDesktopClients({
          cloudServer: CloudServerSchema.parse(window.location.origin),
          ...createLocalEndpointStandIn().inputs,
          fetch: (url, init) => fetch(url, init),
        }),
      );
      const brainId =
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    }
    forwardItems = [{ kind: 'tag', name: 'roadmap' }];
    renderWithI18n(
      <TooltipProvider>
        <LinksPanel documentPath="notes.md" />
      </TooltipProvider>,
    );

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Outgoing' })).toBeVisible();
    expect(screen.queryByText("This page doesn't link to anything yet.")).toBeNull();
  },
);

test('Outgoing counts only links this version can show in a mixed list', async () => {
  forwardItems = [
    { kind: 'tag', name: 'roadmap' },
    { kind: 'external', url: MAIL, title: MAIL },
  ];
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );

  const link = await screen.findByRole('link', { name: `${MAIL} (opens in a new tab or window)` });
  expect(screen.getAllByRole('link')).toEqual([link]);
  expect(screen.getByRole('button', { name: 'Outgoing 1' })).toBeVisible();
});

describe('Outgoing rows follow the status the server gives each link', () => {
  test('a row the server marks missing is a missing page even when a page with a matching slug exists, and a folder row is a folder', async () => {
    const pageList = pageListDouble({
      pages: new Set(['notes.md', 'guides/setup-guide.md']),
      pagesBySlug: new Map([['setup-guide', 'guides/setup-guide.md']]),
      pagesByBasename: new Map([['setup-guide', 'guides/setup-guide.md']]),
      folderPaths: new Set(['guides']),
    });
    expect(resolveLinkTargetIntent('setup-guide', pageList)).toMatchObject({
      kind: 'navigate',
      hashPath: 'guides/setup-guide.md',
    });
    pageListState.current = pageList;
    forwardItems = [
      { kind: 'missing_document', target: 'setup-guide', anchor: null },
      { kind: 'folder', target: 'guides', path: 'guides' },
      {
        kind: 'document',
        target: 'guides/setup-guide.md',
        id: '00000000-0000-4000-8000-0000000000a1',
        path: 'guides/setup-guide.md',
        title: 'Setup Guide',
        anchor: null,
      },
    ];
    renderWithI18n(
      <TooltipProvider>
        <LinksPanel documentPath="notes.md" />
      </TooltipProvider>,
    );

    const resolved = await screen.findByRole('link', { name: /Setup Guide/ });
    expect(resolved.getAttribute('href')).toContain('guides/setup-guide');

    const missing = screen.getByRole('button', {
      name: 'Missing page: setup-guide. Click to create.',
    });
    expect(missing.tagName).toBe('BUTTON');
    expect(missing.closest('a')).toBeNull();
    expect(
      screen
        .getAllByRole('link')
        .filter((link) => link.getAttribute('href')?.includes('guides/setup-guide')),
    ).toEqual([resolved]);

    const folder = screen.getByRole('link', {
      name: 'Folder target: guides. Click to open the overview.',
    });
    expect(folder.getAttribute('href')).toContain('guides');
    expect(screen.queryByRole('button', { name: /Missing page: guides/ })).toBeNull();
  });
});

test.each([
  ['setup-guide.md', '#/setup-guide.md'],
  ['chosen/setup-guide.md', '#/chosen/setup-guide.md'],
])(
  'creating a missing link target the server stores as %s opens the path the server answered',
  async (serverPath, hash) => {
    const addPage = vi.fn();
    pageListState.current = pageListDouble({ pages: new Set(['notes.md']), addPage });
    forwardItems = [{ kind: 'missing_document', target: 'setup-guide', anchor: null }];
    createdPath = serverPath;
    window.location.hash = '#/notes.md';
    renderWithI18n(
      <TooltipProvider>
        <LinksPanel documentPath="notes.md" />
      </TooltipProvider>,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Missing page: setup-guide. Click to create.' }),
    );
    await waitFor(() => expect(addPage).toHaveBeenCalledOnce());
    expect(addPage.mock.calls[0]?.[0]).toBe(serverPath);
    expect(window.location.hash).toBe(hash);
  },
);

test('unfamiliar assets do not make the assets section look empty', async () => {
  forwardItems = [];
  forwardAssets = [{ kind: 'generated' }];
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );
  expect(await screen.findByText(/can't show these links/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Assets' })).toBeVisible();
  expect(screen.queryByText('This page references no assets.')).toBeNull();
});

test('a file the server reports as untracked shows as a file that exists and goes to its reference', async () => {
  forwardAssets = [
    { kind: 'generated' },
    {
      kind: 'untracked',
      target: 'dist/bundle.js',
      path: 'dist/bundle.js',
      references: [{ role: 'link', line: 4, column: 2 }],
    },
    {
      kind: 'missing',
      target: 'gone.png',
      reason: 'no_such_asset',
      references: [{ role: 'image', line: 6, column: 0 }],
    },
  ];
  const navigations: unknown[] = [];
  const onNav = (event: Event) => navigations.push((event as CustomEvent).detail);
  window.addEventListener(LINT_NAV_EVENT, onNav);
  try {
    renderWithI18n(
      <TooltipProvider>
        <LinksPanel documentPath="notes.md" />
      </TooltipProvider>,
    );
    const row = await screen.findByRole('button', {
      name: 'File dist/bundle.js, line 5. Go to reference.',
    });
    expect(
      await screen.findByRole('button', {
        name: 'Missing image gone.png, line 7. Go to reference.',
      }),
    ).toBeTruthy();
    expect(screen.getAllByText('Missing')).toHaveLength(1);
    expect(screen.queryByText('Unresolvable')).toBeNull();
    fireEvent.click(row);
    expect(navigations).toEqual([
      expect.objectContaining({ documentPath: 'notes.md', line: 5, column: 3 }),
    ]);
  } finally {
    window.removeEventListener(LINT_NAV_EVENT, onNav);
  }
});

test('a missing board embed reads as a missing board and offers no page to create', async () => {
  forwardItems = [{ kind: 'missing_document', target: 'board.excalidraw', anchor: null }];
  renderWithI18n(
    <TooltipProvider>
      <LinksPanel documentPath="notes.md" />
    </TooltipProvider>,
  );

  const row = await screen.findByRole('button', { name: 'Missing board: board.excalidraw.' });
  expect(row).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Missing page/ })).toBeNull();
});

describe('LinksPanel Assets section', () => {
  test('repeated references to one file are separate rows, each named by its line and navigable on its own', async () => {
    forwardAssets = [
      {
        kind: 'missing',
        target: 'assets/shared.csv',
        reason: 'no_such_asset',
        references: [
          { role: 'link', line: 2, column: 1 },
          { role: 'link', line: 9, column: 4 },
        ],
      },
    ];
    const navigations: unknown[] = [];
    const onNav = (event: Event) => navigations.push((event as CustomEvent).detail);
    window.addEventListener(LINT_NAV_EVENT, onNav);
    try {
      renderWithI18n(
        <TooltipProvider>
          <LinksPanel documentPath="notes.md" />
        </TooltipProvider>,
      );
      const rows = [
        await screen.findByRole('button', {
          name: 'Missing file assets/shared.csv, line 3. Go to reference.',
        }),
        screen.getByRole('button', {
          name: 'Missing file assets/shared.csv, line 10. Go to reference.',
        }),
      ];

      fireEvent.click(rows[0]);
      fireEvent.click(rows[1]);
      expect(navigations).toEqual([
        expect.objectContaining({ line: 3, column: 2 }),
        expect.objectContaining({ line: 10, column: 5 }),
      ]);
    } finally {
      window.removeEventListener(LINT_NAV_EVENT, onNav);
    }
  });

  test('a partial response (no assets) is called out without hiding document relationships', async () => {
    forwardItems = [{ kind: 'external', url: 'https://example.com', title: 'https://example.com' }];
    forwardAssets = undefined;
    renderWithI18n(
      <TooltipProvider>
        <LinksPanel documentPath="notes.md" />
      </TooltipProvider>,
    );

    expect(await screen.findByText("Asset details aren't available yet.")).toBeTruthy();
    expect(screen.getByRole('link', { name: /example\.com/ })).toBeTruthy();
  });
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
