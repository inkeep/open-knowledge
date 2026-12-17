import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  type ListedPageFilenames,
  PageListProvider,
  useOptionalPageList,
} from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices, waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import type { Brain } from '@/lib/brain-paths';
import { localBrainPrincipal } from '@/lib/brain-principal';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { deleteStoredDatabase } from '@/lib/browser-storage/indexed-db';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { offlineListingDatabaseName } from '@/lib/offline-listing-store';
import { readSavedPageList } from '@/lib/saved-page-list';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { AgentMarkdown } from './AgentMarkdown';
import { setChatFileLinkScope } from './chat-file-links';
import { buildDocPathResolver, setDocPathResolver } from './doc-path-links';
import { DocPathResolverReadyContext } from './doc-path-links-context';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries,
}));

const workspace: Brain = { contentDir: '/Users/sam/wine-notes', pathSeparator: '/' };
const DEVICE_BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
const CLOUD_SERVER = parseCloudServer('https://cloud.example');
const CLOUD_BRAIN_ID = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
const documentIndex = documentIndexOf(
  new Map([
    ['wineries/atwater-vineyards.md', storedDocumentPath('wineries/atwater-vineyards.md')],
    ['tasting-log.md', storedDocumentPath('tasting-log.md')],
  ]),
  true,
);

function renderReply(text: string, width?: number) {
  const resolver = buildDocPathResolver({ workspace, documentIndex });
  setDocPathResolver(resolver);
  return renderWithI18n(
    <DocPathResolverReadyContext value={resolver !== null}>
      <div data-testid="message" style={width === undefined ? undefined : { width }}>
        <AgentMarkdown text={text} />
      </div>
    </DocPathResolverReadyContext>,
  );
}

afterEach(async () => {
  toast.clearAll();
  await waitForToastRemovals();
  cleanup();
  setDocPathResolver(null);
  setChatFileLinkScope(null);
});

function desktopReveals(
  answer: { ok: true; outcome: 'revealed' } | { ok: false; reason: 'not-found' },
) {
  const revealed: string[] = [];
  const shown: string[] = [];
  const openedFileLinks: string[] = [];
  vi.stubGlobal('okDesktop', {
    config: { cloudServer: CLOUD_SERVER },
    shell: {
      openFileLink: async (url: string) => {
        openedFileLinks.push(url);
        return 'opened';
      },
      revealExternal: async (path: string) => {
        revealed.push(path);
        return answer;
      },
      revealAsset: async (relPath: string) => {
        shown.push(relPath);
        return { ok: true };
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return { revealed, shown, openedFileLinks };
}

function startWithoutHash(): void {
  window.location.hash = '';
  onTestFinished(() => {
    window.location.hash = '';
  });
}

async function renderedEquation(container: HTMLElement): Promise<HTMLElement> {
  return vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display .katex-html');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
}

test('a click and a middle click on a mail link in a reply hand its address to the desktop bridge', () => {
  const opened: string[] = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  renderReply('Write to [the team](mailto:team@example.com).');
  const link = screen.getByRole('link', { name: 'the team' });

  expect(fireEvent.click(link)).toBe(false);
  expect(
    fireEvent(link, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(opened).toEqual(['mailto:team@example.com', 'mailto:team@example.com']);
});

test('a click on a JetBrains file link in a reply hands its address to the desktop bridge instead of showing it blocked', () => {
  const opened: string[] = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const toolboxLink =
    'jetbrains://php-storm/navigate/reference?project=example-project&path=src%2FExample.php';
  renderReply(`[Open Example.php in PhpStorm](${toolboxLink})`);
  const link = screen.getByRole('link', { name: 'Open Example.php in PhpStorm' });

  expect(fireEvent.click(link)).toBe(false);
  expect(opened).toEqual([toolboxLink]);
  expect(screen.getByTestId('message').textContent).not.toContain('[blocked]');
});

test('a click on a file path outside the brain asks the desktop app to show it in its folder', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  const path = '/Users/sam/.openknowledge-cloud/uploads/draft-1/Pizza.pdf';
  renderReply(`I saved the slides as a PDF: [${path}](${path})`);

  expect(fireEvent.click(screen.getByRole('link', { name: path }))).toBe(false);
  expect(revealed).toEqual([path]);
});

test('a double-click on a file path asks the desktop app only once', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');
  const link = screen.getByRole('link', { name: 'the draft' });

  fireEvent.click(link, { detail: 1 });
  expect(fireEvent.click(link, { detail: 2 })).toBe(false);

  expect(revealed).toEqual(['/Users/sam/Downloads/draft.pdf']);
});

test('a middle double-click on a file path asks the desktop app only once', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');
  const link = screen.getByRole('link', { name: 'the draft' });
  const middleClick = (detail: number) =>
    fireEvent(
      link,
      new MouseEvent('auxclick', { button: 1, detail, bubbles: true, cancelable: true }),
    );

  middleClick(1);
  expect(middleClick(2)).toBe(false);

  expect(revealed).toEqual(['/Users/sam/Downloads/draft.pdf']);
});

test('a click on a listed file inside the brain opens it in the app', () => {
  startWithoutHash();
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({
    workspace,
    isListedFile: (relPath) => relPath === 'labels/atwater-2019.png',
  });
  renderReply('Here is [the label](/Users/sam/wine-notes/labels/atwater-2019.png).');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the label' }))).toBe(false);
  expect(window.location.hash).toBe(hashFromAssetPath('labels/atwater-2019.png'));
  expect(revealed).toEqual([]);
});

test('a listed file the reply names relative to the brain opens it in the app', () => {
  startWithoutHash();
  desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({
    workspace,
    isListedFile: (relPath) => relPath === 'labels/atwater-2019.png',
  });
  renderReply('Here is the [label scan](./labels/atwater-2019.png).');

  expect(fireEvent.click(screen.getByRole('link', { name: 'label scan' }))).toBe(false);
  expect(window.location.hash).toBe(hashFromAssetPath('labels/atwater-2019.png'));
});

test('a click on a brain file the brain does not list shows it in its folder', () => {
  const { revealed, shown } = desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  renderReply('[the export](/Users/sam/wine-notes/exports/2026.csv)');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the export' }))).toBe(false);
  expect(shown).toEqual(['exports/2026.csv']);
  expect(revealed).toEqual([]);
});

test('a file path the desktop app cannot find says so instead of doing nothing', async () => {
  desktopReveals({ ok: false, reason: 'not-found' });
  renderWithI18n(<BaseToaster />);
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');

  fireEvent.click(screen.getByRole('link', { name: 'the draft' }));

  await waitFor(() =>
    expect(shownNotices()).toEqual([
      { type: 'error', title: "Couldn't find draft.pdf.", description: null },
    ]),
  );
});

test.each([
  ['a Markdown link', '[Install the plugin](jetbrains://idea/plugin?id=com.example.plugin)'],
  [
    'an HTML link',
    '<a href="jetbrains://idea/plugin?id=com.example.plugin">Install the plugin</a>',
  ],
])('%s to a JetBrains action other than opening a file stays blocked', (_form, reply) => {
  renderReply(reply);

  expect(screen.queryByRole('link', { name: /Install the plugin/ })).toBeNull();
  expect(screen.getByTestId('message').textContent).toContain('[blocked]');
});

test('links the agent wrote relative to the page it edited open those pages in the app', () => {
  renderReply(
    'Updated [Atwater Vineyards](../wineries/atwater-vineyards.md) and the [tasting log](../tasting-log.md).',
  );

  expect(screen.getByRole('link', { name: 'Atwater Vineyards' }).getAttribute('href')).toBe(
    '#/wineries/atwater-vineyards.md',
  );
  expect(screen.getByRole('link', { name: 'tasting log' }).getAttribute('href')).toBe(
    '#/tasting-log.md',
  );
});

test('outside the desktop app a link to a markdown file no page matches reads as plain text', () => {
  const { container } = renderReply(
    'See [their notes](/Users/other/notes/x.md) and [the old draft](../drafts/missing.md#intro).',
  );

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('See their notes and the old draft.');
});

test('a relative link to a markdown file no page matches reads as plain text in the desktop app', () => {
  desktopReveals({ ok: true, outcome: 'revealed' });
  const { container } = renderReply('See [the old draft](../drafts/missing.md#intro).');

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('See the old draft.');
});

test.for<[string, string]>([
  ['with an encoded file extension', 'See [the old draft](../drafts/missing%2Emd).'],
  [
    'as a reference defined in the same block',
    '> See [the old draft][old].\n>\n> [old]: ../drafts/missing.md',
  ],
  ['as an HTML link', 'See <a href="../drafts/missing.md">the old draft</a>.'],
  [
    'as an HTML link with a space after its address',
    'See <a href="../drafts/missing.md ">the old draft</a>.',
  ],
  [
    'as an HTML link with a line break inside its address',
    'See <a href="../drafts/missing.m&#10;d">the old draft</a>.',
  ],
])(
  'a relative link to a markdown file no page matches reads as plain text in the desktop app when written %s',
  ([, reply]) => {
    desktopReveals({ ok: true, outcome: 'revealed' });
    const { container } = renderReply(reply);

    expect(container.textContent?.trim()).toBe('See the old draft.');
    expect(screen.queryByRole('link')).toBeNull();
  },
);

test.for<[string, string]>([
  ['to a markdown file', 'See [the readme](//example.com/docs/readme.md).'],
  ['to a file that is not a page', 'See [the readme](//example.com/docs/readme.pdf).'],
  [
    'as an HTML link with a backslash after its first slash',
    'See <a href="/\\example.com/docs/readme.md">the readme</a>.',
  ],
])(
  'a link to another server written without its scheme reads as plain text in the desktop app when written %s',
  ([, reply]) => {
    desktopReveals({ ok: true, outcome: 'revealed' });
    const { container } = renderReply(reply);

    expect(container.textContent?.trim()).toBe('See the readme.');
    expect(screen.queryByRole('link')).toBeNull();
  },
);

test('the label of a relative markdown link no page matches stays plain text even when it reads like an issue reference', () => {
  desktopReveals({ ok: true, outcome: 'revealed' });
  const { container } = renderReply('See [inkeep/openknowledge#123](../drafts/missing.md).');

  expect(container.textContent).toBe('See inkeep/openknowledge#123.');
  expect(screen.queryByRole('link')).toBeNull();
});

test('a click on a markdown file outside the brain opens it in the desktop app', async () => {
  const { openedFileLinks, revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply(
    'Done. [Final migration report](</Users/sam/OK backup/migration-report.md>) is in the backup folder.',
  );

  expect(fireEvent.click(screen.getByRole('link', { name: 'Final migration report' }))).toBe(false);

  await vi.waitFor(() =>
    expect(openedFileLinks).toEqual(['file:///Users/sam/OK%20backup/migration-report.md']),
  );
  expect(revealed).toEqual([]);
});

test('a click on a markdown file outside the brain whose name holds a percent sign opens that same file', async () => {
  const { openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply(
    '[the tally](</Users/sam/OK backup/100% done.md>) and [the final report](</Users/sam/OK backup/report%2520final.md>)',
  );

  expect(fireEvent.click(screen.getByRole('link', { name: 'the tally' }))).toBe(false);
  expect(fireEvent.click(screen.getByRole('link', { name: 'the final report' }))).toBe(false);

  await vi.waitFor(() =>
    expect(openedFileLinks.toSorted()).toEqual([
      'file:///Users/sam/OK%20backup/100%25%20done.md',
      'file:///Users/sam/OK%20backup/report%2520final.md',
    ]),
  );
});

test('a click on an HTML file outside the brain shows it in its folder instead of opening it', () => {
  const { revealed, openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply('[the export](/Users/sam/Downloads/tasting.html)');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the export' }))).toBe(false);
  expect(revealed).toEqual(['/Users/sam/Downloads/tasting.html']);
  expect(openedFileLinks).toEqual([]);
});

test('a click on a brain markdown file no page matches shows it in its folder', () => {
  const { shown, openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  renderReply('[the ignored draft](/Users/sam/wine-notes/drafts/ignored.md)');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the ignored draft' }))).toBe(false);
  expect(shown).toEqual(['drafts/ignored.md']);
  expect(openedFileLinks).toEqual([]);
});

function showBrain(host: 'device' | 'cloud'): void {
  if (DEVICE_BRAIN_ID === undefined || CLOUD_SERVER === undefined || CLOUD_BRAIN_ID === undefined) {
    throw new Error('a fixture value was refused');
  }
  enterBrain(
    host === 'device'
      ? { brain: { host, brainId: DEVICE_BRAIN_ID }, server: 'http://127.0.0.1:4100' }
      : {
          brain: {
            host,
            account: { server: CLOUD_SERVER, accountId: 'account-a' },
            workspaceId: 'workspace',
            brainId: CLOUD_BRAIN_ID,
          },
          name: 'Wine notes',
        },
  );
  onTestFinished(() => switchBrainScope({ brainPath: null }));
}

test('a page path in the brain stays text until the page listing loads, then opens the page in the app', () => {
  desktopReveals({ ok: true, outcome: 'revealed' });
  showBrain('device');
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  const reply = (listingLoaded: boolean) => (
    <DocPathResolverReadyContext value={listingLoaded}>
      <AgentMarkdown text="Updated [Atwater Vineyards](/Users/sam/wine-notes/wineries/atwater-vineyards.md)." />
    </DocPathResolverReadyContext>
  );
  const { container, rerender } = renderWithI18n(reply(false));

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('Updated Atwater Vineyards.');

  setDocPathResolver(buildDocPathResolver({ workspace, documentIndex }));
  rerender(reply(true));

  expect(screen.getByRole('link', { name: 'Atwater Vineyards' }).getAttribute('href')).toBe(
    '#/wineries/atwater-vineyards.md',
  );
});

test('a Cloud page path from the brain root stays text until the page listing loads, then opens the page in the app', () => {
  desktopReveals({ ok: true, outcome: 'revealed' });
  showBrain('cloud');
  const reply = (listing: ListedPageFilenames | undefined) => (
    <AgentMarkdown text="See [the first guide](/Guide/First.md)." cloudPageFilenames={listing} />
  );
  const { container, rerender } = renderWithI18n(reply(undefined));

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('See the first guide.');

  rerender(
    reply({
      byFilename: new Map([['Guide/First.md', storedDocumentPath('Guide/First.md')]]),
      revision: 1,
    }),
  );

  expect(screen.getByRole('link', { name: 'the first guide' }).getAttribute('href')).toBe(
    '#/Guide/First.md',
  );
});

test('a Cloud page path with an encoded file extension stays text until the page listing loads, then opens the page in the app', () => {
  desktopReveals({ ok: true, outcome: 'revealed' });
  showBrain('cloud');
  const reply = (listing: ListedPageFilenames | undefined) => (
    <AgentMarkdown text="See [the first guide](/Guide/First%2Emd)." cloudPageFilenames={listing} />
  );
  const { container, rerender } = renderWithI18n(reply(undefined));

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('See the first guide.');

  rerender(
    reply({
      byFilename: new Map([['Guide/First.md', storedDocumentPath('Guide/First.md')]]),
      revision: 1,
    }),
  );

  expect(screen.getByRole('link', { name: 'the first guide' }).getAttribute('href')).toBe(
    '#/Guide/First.md',
  );
});

function ThreadReply({ text }: { text: string }) {
  const pageList = useOptionalPageList();
  const resolver =
    pageList === null || pageList.loading
      ? null
      : buildDocPathResolver({ workspace, documentIndex: pageList.documentIndex });
  setDocPathResolver(resolver);
  return (
    <DocPathResolverReadyContext value={resolver !== null}>
      <AgentMarkdown text={text} />
      {pageList?.error != null && <span data-testid="listing-failed" />}
      {pageList?.loading === true && (
        <span data-testid={pageList.savedListing ? 'saved-list-shown' : 'first-listing-loading'} />
      )}
    </DocPathResolverReadyContext>
  );
}

const ATWATER_LISTING = listingOf([
  {
    isSymlink: false,
    targetPath: null,
    kind: 'document',
    docName: 'wineries/atwater-vineyards.md',
    path: 'wineries/atwater-vineyards.md',
    docExt: '.md',
    title: 'Atwater Vineyards',
  },
]);

const ATWATER_REPLY =
  'Updated [Atwater Vineyards](/Users/sam/wine-notes/wineries/atwater-vineyards.md).';

test('a page path in the brain stays text after the first page listing fails, then opens the page in the app once a retry loads it', async () => {
  const { revealed, shown } = desktopReveals({ ok: true, outcome: 'revealed' });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    logged.mockRestore();
    listBrainEntries.mockReset();
    __resetDocumentListInflightForTests();
  });
  showBrain('device');
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  listBrainEntries.mockRejectedValueOnce(listingUnreachable()).mockResolvedValue(ATWATER_LISTING);
  await loadBrainListing();
  const { container } = renderWithI18n(
    <PageListProvider>
      <ThreadReply text={ATWATER_REPLY} />
    </PageListProvider>,
  );

  await screen.findByTestId('listing-failed');
  expect(container.textContent).toBe('Updated Atwater Vineyards.');
  expect(screen.queryByRole('link')).toBeNull();

  window.dispatchEvent(new Event('online'));

  await vi.waitFor(
    () =>
      expect(screen.getByRole('link', { name: 'Atwater Vineyards' }).getAttribute('href')).toBe(
        '#/wineries/atwater-vineyards.md',
      ),
    { timeout: 5_000 },
  );
  expect(revealed).toEqual([]);
  expect(shown).toEqual([]);
});

test('a page path in the brain stays text while its first page listing loads and while a reopened brain shows its saved page list', async () => {
  const { revealed, shown } = desktopReveals({ ok: true, outcome: 'revealed' });
  const brainId = parseDeviceBrainId(crypto.randomUUID());
  if (brainId === undefined) throw new Error('a fixture value was refused');
  onTestFinished(() => {
    listBrainEntries.mockReset();
    __resetDocumentListInflightForTests();
    setBrowserBrainId(null);
    switchBrainScope({ brainPath: null });
  });
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4100' });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal(
    localBrainPrincipal({ id: 'sam', displayName: 'Sam', displayEmail: '', source: 'git_config' }),
  );
  const savedListDatabase = offlineListingDatabaseName();
  if (savedListDatabase === undefined) throw new Error('the brain has no saved page list store');
  onTestFinished(() => {
    deleteStoredDatabase(savedListDatabase);
  });
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  await loadBrainListing();
  const firstListing = Promise.withResolvers<BrainListing>();
  listBrainEntries.mockReturnValueOnce(firstListing.promise);
  const reply = (
    <PageListProvider>
      <ThreadReply text={ATWATER_REPLY} />
    </PageListProvider>
  );
  const pageLink = page.getByRole('link', { name: 'Atwater Vineyards' });

  const firstOpen = renderWithI18n(reply);
  await expect.element(page.getByTestId('first-listing-loading')).toBeInTheDocument();
  expect(firstOpen.container.textContent).toBe('Updated Atwater Vineyards.');
  expect(screen.queryByRole('link')).toBeNull();

  firstListing.resolve(ATWATER_LISTING);
  await expect.element(pageLink).toHaveAttribute('href', '#/wineries/atwater-vineyards.md');
  await vi.waitFor(async () => expect(await readSavedPageList()).not.toBeNull(), {
    timeout: 5_000,
  });
  firstOpen.unmount();
  __resetDocumentListInflightForTests();

  const confirmation = Promise.withResolvers<BrainListing>();
  listBrainEntries.mockReturnValueOnce(confirmation.promise);
  const reopened = renderWithI18n(reply);
  await expect.element(page.getByTestId('saved-list-shown')).toBeInTheDocument();
  expect(reopened.container.textContent).toBe('Updated Atwater Vineyards.');
  expect(screen.queryByRole('link')).toBeNull();

  confirmation.resolve(ATWATER_LISTING);
  await expect.element(pageLink).toHaveAttribute('href', '#/wineries/atwater-vineyards.md');
  expect(revealed).toEqual([]);
  expect(shown).toEqual([]);
});

test('in a Cloud brain whose page listing has loaded, a markdown file outside it opens', async () => {
  const { openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  showBrain('cloud');
  renderWithI18n(
    <AgentMarkdown
      text="[the report](/Users/sam/Downloads/report.md)"
      cloudPageFilenames={{
        byFilename: new Map([['Guide/First.md', storedDocumentPath('Guide/First.md')]]),
        revision: 1,
      }}
    />,
  );

  expect(fireEvent.click(screen.getByRole('link', { name: 'the report' }))).toBe(false);

  await vi.waitFor(() =>
    expect(openedFileLinks).toEqual(['file:///Users/sam/Downloads/report.md']),
  );
});

test('with no brain open, a markdown file outside it opens without waiting for a page listing', async () => {
  const { openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderWithI18n(<AgentMarkdown text="[the report](/Users/sam/Downloads/report.md)" />);

  expect(fireEvent.click(screen.getByRole('link', { name: 'the report' }))).toBe(false);

  await vi.waitFor(() =>
    expect(openedFileLinks).toEqual(['file:///Users/sam/Downloads/report.md']),
  );
});

test('in a brain whose loaded listing has no pages, a markdown file outside it opens', async () => {
  const { openedFileLinks } = desktopReveals({ ok: true, outcome: 'revealed' });
  showBrain('device');
  renderWithI18n(
    <PageListProvider enabled={false}>
      <AgentMarkdown text="[the report](/Users/sam/Downloads/report.md)" />
    </PageListProvider>,
  );

  expect(fireEvent.click(screen.getByRole('link', { name: 'the report' }))).toBe(false);

  await vi.waitFor(() =>
    expect(openedFileLinks).toEqual(['file:///Users/sam/Downloads/report.md']),
  );
});

test('a link to a file that is not a page stays a link', () => {
  renderReply('Here is the [label scan](./labels/atwater-2019.png).');

  expect(screen.getByRole('link', { name: 'label scan' }).getAttribute('href')).toBe(
    '/labels/atwater-2019.png',
  );
});

test('a web link still opens outside the app, even when it ends in .md', () => {
  renderReply('Read the [guide](https://example.com/guide.md).');

  const link = screen.getByRole('link', { name: 'guide' });
  expect(link.getAttribute('href')).toBe('https://example.com/guide.md');
  expect(link.getAttribute('target')).toBe('_blank');
});

test('a qualified GitHub reference links to its issue in a new context, but not inside code or a bare number', () => {
  const { container } = renderReply('Fixes acme/demo-repo#4971, not `acme/demo-repo#1` or #12.');

  const link = screen.getByRole('link', { name: 'acme/demo-repo#4971' });
  expect(link.getAttribute('href')).toBe('https://github.com/acme/demo-repo/issues/4971');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(container.querySelectorAll('a')).toHaveLength(1);
});

test('display math the agent wrote renders as an equation', async () => {
  const { container } = renderReply(
    'The variance is\n\n$$\n\\sigma^2 = \\frac{1}{n}\\sum_i (x_i - \\mu)^2\n$$',
  );

  await vi.waitFor(
    () => expect(container.querySelector('.katex-display .katex-html')).not.toBeNull(),
    { timeout: 5_000 },
  );
  expect(container.textContent).not.toContain('$$');
});

test('double-dollar math inside a sentence renders inline', async () => {
  const { container } = renderReply('The area is $$\\pi r^2$$ for a circle.');

  await vi.waitFor(() => expect(container.querySelector('p .katex .katex-html')).not.toBeNull(), {
    timeout: 5_000,
  });
  expect(container.querySelector('.katex-display')).toBeNull();
});

test('a lone double dollar sign in prose stays text beside a rendered equation', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\nIn bash, $$ expands to the PID of the shell.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('In bash, $$ expands to the PID of the shell.');
});

test.each([
  ['closing $$ glued to the last line', '$$\n\\begin{aligned}\na &= 1\n\\end{aligned}$$'],
  ['opening $$ glued to the first line', '$$\\begin{aligned}\na &= 1\n\\end{aligned}\n$$'],
])('an equation with its %s still renders, and the reply goes on as Markdown', async (_, math) => {
  const { container } = renderReply(`${math}\n\nThen **bold** text.`);

  await renderedEquation(container);
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
  expect(container.textContent).not.toContain('$$');
});

test('a line that starts with $$ and never closes stays text, and the rest of the reply still renders', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\n$$ is the shell PID.\n\nThen **bold** text.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('$$ is the shell PID.');
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
});

test('a $$ prose line above a code block leaves the block as written, and the reply goes on', async () => {
  const { container } = renderReply(
    '$$\nx^2\n$$\n\n$$ is the shell PID.\n```sh\necho $$\n$$\n```\n\nThen **bold** text.',
  );

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  await vi.waitFor(() => expect(container.querySelector('pre')?.innerText).toBe('echo $$\n$$'), {
    timeout: 5_000,
  });
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
});

test('math pushed out of its message by a negative kern cannot paint over what is beside it', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(800, 400);
  const { container, getByTestId } = renderWithI18n(
    <div data-testid="message" style={{ marginLeft: 500, width: 240 }}>
      <AgentMarkdown text="Shifted $$\kern{-20em}X$$ here." />
    </div>,
  );

  const glyph = await vi.waitFor(
    () => {
      const found = [...container.querySelectorAll<HTMLElement>('.katex-html *')].find(
        (element) => element.childElementCount === 0 && element.textContent === 'X',
      );
      if (found === undefined) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  const rect = glyph.getBoundingClientRect();
  expect(rect.right).toBeLessThan(getByTestId('message').getBoundingClientRect().left);
  expect(rect.left).toBeGreaterThan(0);
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  expect(hit).not.toBeNull();
  expect(hit?.closest('.katex')).toBeNull();
});

test('an equation wider than the message scrolls inside its own block', async () => {
  const { container, getByTestId } = renderReply(
    `$$\n${Array.from({ length: 30 }, (_, index) => `x_{${index}}`).join(' + ')}\n$$`,
    240,
  );

  const display = await vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  expect(getComputedStyle(display).overflowX).toBe('auto');
  expect(display.scrollWidth).toBeGreaterThan(display.clientWidth);
  const message = getByTestId('message');
  expect(message.scrollWidth).toBe(message.clientWidth);
});

test('a huge size written in an equation is capped', async () => {
  const { container } = renderReply('$$\n\\rule{100000em}{1em}\n$$');

  const display = await vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  expect(display.scrollWidth).toBeLessThan(1000);
});

test('dollar amounts stay plain text beside a rendered equation', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\nIt costs $5 today and $10 tomorrow.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('It costs $5 today and $10 tomorrow.');
});

describe('AgentMarkdown', () => {
  test('renders emphasis and inline code as elements, not raw delimiters', () => {
    const { container } = renderWithI18n(<AgentMarkdown text="**bold** and `inline`" />);
    expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
    expect(container.querySelector('code')?.textContent).toBe('inline');
    expect(container.textContent).not.toContain('**');
  });

  test('untrusted text renders no raw HTML element and loads no image', () => {
    const { container } = renderWithI18n(
      <AgentMarkdown text="<b>bold</b> then ![a chart](https://example.com/x.png)" untrusted />,
    );
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('bold');
    expect(container.textContent).toContain('a chart');
  });

  test('a json fence from a tool result highlights as a code block and takes a className', async () => {
    const { container } = renderWithI18n(
      <AgentMarkdown text={'```json\n{\n  "ok": true\n}\n```'} className="ok-tool-body" />,
    );
    expect(container.querySelector('.ok-tool-body')).not.toBeNull();
    await waitFor(() => {
      expect(container.querySelector('pre')?.textContent).toContain('"ok": true');
    });
    expect(container.textContent).not.toContain('```');
  });

  test('renders fenced code blocks', async () => {
    const { container } = renderWithI18n(<AgentMarkdown text={'```ts\nconst x = 1;\n```'} />);
    await waitFor(() => {
      expect(container.querySelector('pre')?.textContent).toContain('const x = 1;');
    });
  });

  test('code blocks keep one wrapper span per line', async () => {
    const { container } = renderWithI18n(
      <AgentMarkdown text={'```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```'} />,
    );
    await waitFor(() => {
      expect(container.querySelectorAll('pre code > span')).toHaveLength(3);
    });
  });

  test('renders lists and headings structurally', () => {
    const { container } = renderWithI18n(<AgentMarkdown text={'## Title\n\n- one\n- two'} />);
    expect(container.querySelector('h2')?.textContent).toBe('Title');
    expect(container.querySelectorAll('li')).toHaveLength(2);
  });

  test('an unterminated construct mid-stream shows text without delimiter noise', () => {
    const { container } = renderWithI18n(<AgentMarkdown text="streaming **partial" />);
    expect(container.textContent).toContain('partial');
    expect(container.textContent).not.toContain('**');
  });

  test('sanitizes raw HTML from the agent', () => {
    const { container } = renderWithI18n(
      <AgentMarkdown text='before <img src="x" onerror="window.__pwned = true"> after' />,
    );
    for (const img of container.querySelectorAll('img')) {
      expect(img.getAttribute('onerror')).toBeNull();
    }
    expect(container.querySelector('script')).toBeNull();
  });

  test('hardens links to open in a new context', () => {
    const { container } = renderWithI18n(<AgentMarkdown text="[docs](https://example.com/)" />);
    const anchor = container.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com/');
    expect(anchor?.getAttribute('target')).toBe('_blank');
    expect(anchor?.getAttribute('rel')).toContain('noreferrer');
  });
});

describe('single newlines', () => {
  test('become a line break', () => {
    const { container } = renderWithI18n(<AgentMarkdown text={'first line\nsecond line'} />);
    expect(container.querySelector('br')).not.toBeNull();
  });

  test('leave fenced code alone — its newlines are the code renderer’s', async () => {
    const { container } = renderWithI18n(
      <AgentMarkdown text={'```ts\nconst a = 1;\nconst b = 2;\n```'} />,
    );
    const code = await waitFor(() => {
      const block = container.querySelector('pre');
      expect(block?.textContent).toContain('const b = 2;');
      return block;
    });
    expect(code?.querySelector('br')).toBeNull();
  });

  test('do not cost the renderer its GFM defaults', () => {
    const table = renderWithI18n(<AgentMarkdown text={'| a | b |\n| - | - |\n| 1 | 2 |'} />);
    expect(table.container.querySelector('table')).not.toBeNull();

    const strike = renderWithI18n(<AgentMarkdown text="~~gone~~" />);
    expect(strike.container.querySelector('del')).not.toBeNull();
  });
});

const docsWorkspace: Brain = {
  contentDir: '/Users/tester/repo/books/manual',
  pathSeparator: '/',
};
const docsIndex = documentIndexOf(
  new Map([
    ['reports/foo/REPORT.md', storedDocumentPath('reports/foo/REPORT.md')],
    ['notes/haiku.md', storedDocumentPath('notes/haiku.md')],
    ['notes/@team.md', storedDocumentPath('notes/@team.md')],
  ]),
  true,
);

function renderWithResolver(text: string) {
  const resolver = buildDocPathResolver({ workspace: docsWorkspace, documentIndex: docsIndex });
  setDocPathResolver(resolver);
  return renderWithI18n(
    <DocPathResolverReadyContext value={resolver !== null}>
      <AgentMarkdown text={text} />
    </DocPathResolverReadyContext>,
  );
}

describe('AgentMarkdown doc-path links', () => {
  withAppStylesheet();

  test('a markdown link the agent wrote to a doc opens in-app instead of being blocked', () => {
    const { container } = renderWithResolver(
      'See [REPORT.md](books/manual/reports/foo/REPORT.md) for the findings.',
    );

    const anchor = container.querySelector('[data-testid="agent-thread-doc-link"]');
    expect(anchor?.getAttribute('href')).toBe('#/reports/foo/REPORT.md');
    expect(anchor?.textContent).toBe('REPORT.md');
    expect(container.textContent).not.toContain('[blocked]');
  });

  test('a section link written as ./path.md#slug, the form the project skill prescribes, opens the doc at that heading in-app', () => {
    const { container } = renderWithResolver(
      'The schema is under [Data model](./reports/foo/REPORT.md#data-model).',
    );

    const anchor = container.querySelector('[data-testid="agent-thread-doc-link"]');
    expect(anchor?.getAttribute('href')).toBe('#/reports/foo/REPORT.md#data-model');
    expect(anchor?.getAttribute('target')).toBeNull();
    expect(container.textContent).not.toContain('[blocked]');
  });

  test('a section link written as /path.md#slug, the content-root form, opens the doc at that heading in-app', () => {
    const { container } = renderWithResolver(
      'The schema is under [Data model](/reports/foo/REPORT.md#data-model).',
    );

    const anchor = container.querySelector('[data-testid="agent-thread-doc-link"]');
    expect(anchor?.getAttribute('href')).toBe('#/reports/foo/REPORT.md#data-model');
    expect(anchor?.getAttribute('target')).toBeNull();
  });

  test('a markdown link to a file: URL of a workspace doc opens in-app too', () => {
    const { container } = renderWithResolver(
      '[the report](file:///Users/tester/repo/books/manual/reports/foo/REPORT.md)',
    );

    const anchor = container.querySelector('[data-testid="agent-thread-doc-link"]');
    expect(anchor?.getAttribute('href')).toBe('#/reports/foo/REPORT.md');
    expect(container.textContent).not.toContain('[blocked]');
  });

  test('a repo-root-relative .md path in prose renders as an in-app hash link', () => {
    const { container } = renderWithResolver(
      'Written to books/manual/reports/foo/REPORT.md (458 lines)',
    );
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/reports/foo/REPORT.md');
    expect(link?.getAttribute('target')).toBeNull();
    expect(link?.textContent).toContain('books/manual/reports/foo/REPORT.md');
  });

  test('a backticked path resolves too — the mono styling survives the wrap', () => {
    const { container } = renderWithResolver('see `notes/haiku.md` for the poem');
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/notes/haiku.md');
    expect(link?.querySelector('code')?.textContent).toBe('notes/haiku.md');
  });

  test('a resolved path whose name needs escaping keeps the tooltip readable', () => {
    const { container } = renderWithResolver('see `notes/@team.md` for the roster');
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/notes/%40team.md');
    expect(link?.getAttribute('title')).toBe('Open notes/@team.md');
  });

  test('the tooltip decodes the escapes in a hash the agent wrote itself', () => {
    const { container } = renderWithResolver('[My Notes](#/My%20Notes)');
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/My%20Notes');
    expect(link?.getAttribute('title')).toBe('Open My Notes');
  });

  test('a hash the reader cannot parse leaves the tooltip showing the raw href', () => {
    const { container } = renderWithResolver('[home](#/)');
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link?.getAttribute('title')).toBe('Open #/');
  });

  test('an unresolvable path stays plain text — no link, no create-on-open trap', () => {
    const { container } = renderWithResolver('wrote reports/DOES-NOT-EXIST.md just now');
    expect(container.querySelector('a[data-testid="agent-thread-doc-link"]')).toBeNull();
    expect(container.textContent).toContain('reports/DOES-NOT-EXIST.md');
  });

  test('paths become links when the resolver flips null → ready — the cold-page-load path', async () => {
    setDocPathResolver(null);
    const text = 'see reports/foo/REPORT.md please';
    const { container, rerender } = renderWithI18n(
      <DocPathResolverReadyContext value={false}>
        <AgentMarkdown text={text} />
      </DocPathResolverReadyContext>,
    );
    expect(container.querySelector('a[data-testid="agent-thread-doc-link"]')).toBeNull();

    const resolver = buildDocPathResolver({ workspace: docsWorkspace, documentIndex: docsIndex });
    setDocPathResolver(resolver);
    rerender(
      <DocPathResolverReadyContext value={resolver !== null}>
        <AgentMarkdown text={text} />
      </DocPathResolverReadyContext>,
    );
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/reports/foo/REPORT.md');
  });

  test('an .mdx path renders as an in-app link — the docs site is a Fumadocs .mdx tree', () => {
    const resolver = buildDocPathResolver({
      workspace: docsWorkspace,
      documentIndex: documentIndexOf(
        new Map([['docs/intro.mdx', storedDocumentPath('docs/intro.mdx')]]),
        true,
      ),
    });
    setDocPathResolver(resolver);
    const { container } = renderWithI18n(
      <DocPathResolverReadyContext value={resolver !== null}>
        <AgentMarkdown text="open docs/intro.mdx for the setup steps" />
      </DocPathResolverReadyContext>,
    );
    const link = container.querySelector('a[data-testid="agent-thread-doc-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('#/docs/intro.mdx');
    expect(link?.textContent).toBe('docs/intro.mdx');
  });

  test('a reference-style link stays literal text — the renderer never joins a definition to its reference', () => {
    const { container } = renderWithResolver(
      'see [the report][r]\n\n[r]: books/manual/reports/foo/REPORT.md',
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('[the report][r]');
  });

  test('a heading fragment on a doc link survives onto the in-app route', () => {
    const { container } = renderWithResolver(
      '[findings](books/manual/reports/foo/REPORT.md#findings)',
    );
    const anchor = container.querySelector('[data-testid="agent-thread-doc-link"]');
    expect(anchor?.getAttribute('href')).toBe('#/reports/foo/REPORT.md#findings');
  });

  test('a fragment on a prose or backticked path lands on the in-app route as well', () => {
    const { container } = renderWithResolver(
      'see books/manual/reports/foo/REPORT.md#findings and `reports/foo/REPORT.md#root-cause`',
    );
    const hrefs = Array.from(
      container.querySelectorAll('[data-testid="agent-thread-doc-link"]'),
      (a) => a.getAttribute('href'),
    );
    expect(hrefs).toEqual([
      '#/reports/foo/REPORT.md#findings',
      '#/reports/foo/REPORT.md#root-cause',
    ]);
    expect(container.textContent).toContain(
      'REPORT.md#findings and reports/foo/REPORT.md#root-cause',
    );
  });

  test('a javascript: href never renders as a link, percent-encoded or not', () => {
    for (const href of ['javascript:alert(1)', 'javascript%3Aalert(1)']) {
      const { container, unmount } = renderWithResolver(`[run](${href})`);
      expect(container.querySelector('a[href^="javascript"]'), href).toBeNull();
      expect(container.querySelector('[data-testid="agent-thread-doc-link"]'), href).toBeNull();
      unmount();
    }
  });

  test('an external link keeps target=_blank + Streamdown link styling', () => {
    const { container } = renderWithResolver('see [docs](https://example.com/x)');
    const link = container.querySelector('a[href="https://example.com/x"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toContain('noreferrer');
    container.style.setProperty('--primary', 'rgb(40, 80, 120)');
    if (!(link instanceof HTMLAnchorElement)) throw new Error('The docs link did not render');
    expect(getComputedStyle(link).textDecorationLine).toBe('underline');
    expect(getComputedStyle(link).color).toBe('rgb(40, 80, 120)');
    expect(link?.getAttribute('data-streamdown')).toBe('link');
  });
});
