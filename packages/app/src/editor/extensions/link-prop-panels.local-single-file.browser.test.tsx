import { sharedExtensions } from '@inkeep/openknowledge-core';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { Editor, Extension } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, type Mock, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { InternalLinkPropPanel } from './InternalLinkPropPanel';
import { findMarkIdAt, markIdentityPlugin } from './mark-identity';
import { WikiLinkPropPanel } from './WikiLinkPropPanel';

const NOTE = 'trip-notes.md';
const BROWSER_NOTE = "This link won't open in the browser.";

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  documentPath: NOTE,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

type Host = 'brain' | 'desktop' | 'browser' | 'cloud-share' | 'not-yet-known';

let editor: Editor | null = null;

afterEach(async () => {
  cleanup();
  editor?.destroy();
  editor = null;
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
  setBrowserBrainId(null);
  switchBrainScope(getBrainScope());
  window.location.hash = '';
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

function configBody(singleFile: boolean): Response {
  return Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile });
}

function serveConfig(answer: () => Response | Promise<Response>): { readonly asked: () => number } {
  let asked = 0;
  stubApiRoutes({
    '/v1/brains/local/bootstrap': async () => {
      asked += 1;
      return answer();
    },
  });
  return { asked: () => asked };
}

function enterHost(host: Host): void {
  if (host === 'desktop') {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
  }
  if (host === 'browser') serveConfig(() => configBody(true));
  if (host === 'brain') serveConfig(() => configBody(false));
}

function Frame({ host, children }: { host: Host; children: ReactNode }) {
  return (
    <FileAccessContext value={host === 'cloud-share' ? SHARED_FILE : null}>
      <SingleFileModeProvider>
        <PageListProvider enabled={false}>
          <TooltipProvider>{children}</TooltipProvider>
        </PageListProvider>
      </SingleFileModeProvider>
    </FileAccessContext>
  );
}

interface Opened {
  readonly onNavigate: Mock<(newTab: boolean) => boolean>;
  readonly onClose: Mock<() => void>;
}

function openMarkdownLink(
  host: Host,
  href: string,
  linkStyle: 'inline' | 'full' = 'inline',
): Opened {
  const created = new Editor({
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testMarkIdentity',
        addProseMirrorPlugins: () => [markIdentityPlugin({ markTypes: ['link'] })],
      }),
    ],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'linked file',
              marks: [{ type: 'link', attrs: { href, linkStyle } }],
            },
          ],
        },
      ],
    },
  });
  editor = created;
  const nodeId = findMarkIdAt(created.state, 2, 'link');
  if (nodeId === null) throw new Error('link mark not registered');
  const onNavigate = vi.fn((_newTab: boolean) => true);
  const onClose = vi.fn(() => {});
  enterHost(host);
  renderWithI18n(
    <Frame host={host}>
      <InternalLinkPropPanel
        editor={created}
        nodeId={nodeId}
        sourceDocumentPath={NOTE}
        onClose={onClose}
        onNavigate={onNavigate}
      />
    </Frame>,
  );
  return { onNavigate, onClose };
}

function openWikiLink(host: Host, target: string, anchor: string | null = null): Opened {
  const created = new Editor({ extensions: sharedExtensions });
  editor = created;
  const node = { attrs: { target, alias: null, anchor }, nodeSize: 1 };
  const panelEditor = {
    state: { doc: { nodeAt: () => node } },
    view: created.view,
  } as unknown as Editor;
  const onNavigate = vi.fn((_newTab: boolean) => true);
  const onClose = vi.fn(() => {});
  enterHost(host);
  renderWithI18n(
    <Frame host={host}>
      <WikiLinkPropPanel
        editor={panelEditor}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={onClose}
        onNavigate={onNavigate}
      />
    </Frame>,
  );
  return { onNavigate, onClose };
}

async function popover(name: string): Promise<HTMLElement> {
  return screen.findByRole('dialog', { name });
}

function linkName(): HTMLElement {
  const name = document.querySelector<HTMLElement>(
    '[data-slot="internal-link-prop-panel-text"], [data-slot="wiki-link-prop-panel-text"]',
  );
  if (name === null) throw new Error('link name not rendered');
  return name;
}

function expectEditControls() {
  expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Create page/ })).toBeNull();
}

const MARKDOWN_LINKS_TO_OTHER_FILES = [
  { href: 'packing-list.md', shown: 'packing-list' },
  { href: 'drafts/day-one.md', shown: 'drafts/day-one' },
  { href: 'packing-list.md#gear', shown: 'packing-list#gear' },
  { href: 'setup', shown: 'setup' },
  { href: 'drafts/', shown: 'drafts' },
  { href: '../budget.md', shown: '../budget.md' },
  { href: '../archive/last-year.md', shown: '../archive/last-year.md' },
];

const WIKI_LINKS_TO_OTHER_FILES = [
  { target: 'packing-list', anchor: null, shown: 'packing-list' },
  { target: 'Packing List', anchor: null, shown: 'Packing List' },
  { target: 'drafts/day-one', anchor: null, shown: 'drafts/day-one' },
  { target: 'packing-list', anchor: 'gear', shown: 'packing-list#gear' },
  { target: '../parent', anchor: null, shown: '../parent' },
];

describe('a desktop single-file window', () => {
  test.each(MARKDOWN_LINKS_TO_OTHER_FILES)(
    'the markdown link $href reads as a page link with Edit, Copy link and Remove and no Create page',
    async ({ href, shown }) => {
      openMarkdownLink('desktop', href);

      const panel = await popover(`Page link: ${shown}`);

      expectEditControls();
      expect(panel).not.toHaveAccessibleDescription();
      expect(screen.queryByText(BROWSER_NOTE)).toBeNull();
    },
  );

  test.each(WIKI_LINKS_TO_OTHER_FILES)(
    'the wiki link [[$target]] (section $anchor) reads as a wiki link with Edit, Copy link and Remove and no Create page',
    async ({ target, anchor, shown }) => {
      openWikiLink('desktop', target, anchor);

      const panel = await popover(`Wiki link: ${shown}`);

      expectEditControls();
      expect(panel).not.toHaveAccessibleDescription();
    },
  );

  test.each([
    {
      kind: 'markdown',
      open: () => openMarkdownLink('desktop', 'packing-list.md'),
      says: 'Page link',
    },
    { kind: 'wiki', open: () => openWikiLink('desktop', 'packing-list'), says: 'Wiki link' },
  ])('the $kind link icon names the link kind on hover', async ({ open, says }) => {
    open();
    await popover(`${says}: packing-list`);
    const icon = document.querySelector<HTMLElement>(
      '[data-slot="internal-link-prop-panel-icon-trigger"], [data-slot="wiki-link-prop-panel-icon-trigger"]',
    );
    if (icon === null) throw new Error('icon tooltip trigger not rendered');

    await userEvent.hover(icon);

    expect(await screen.findByRole('tooltip', { name: says })).toHaveTextContent(says);
  });

  test.each([
    {
      link: 'packing-list.md',
      open: () => openMarkdownLink('desktop', 'packing-list.md'),
      shown: 'packing-list',
    },
    {
      link: '../budget.md',
      open: () => openMarkdownLink('desktop', '../budget.md'),
      shown: '../budget.md',
    },
    { link: 'photo.jpg', open: () => openMarkdownLink('desktop', 'photo.jpg'), shown: 'photo.jpg' },
    {
      link: '[[packing-list]]',
      open: () => openWikiLink('desktop', 'packing-list'),
      shown: 'packing-list',
    },
  ])(
    'clicking the name of $link hands the click to the link, closes the popover and leaves the page where it is',
    async ({ open, shown }) => {
      window.location.hash = `#/${NOTE}`;
      const { onNavigate, onClose } = open();

      await userEvent.click(await screen.findByRole('link', { name: shown }));

      expect(onNavigate).toHaveBeenCalledWith(false, false, false);
      expect(onClose).toHaveBeenCalledOnce();
      expect(window.location.hash).toBe(`#/${NOTE}`);
    },
  );

  test('clicking a bare Windows drive link hands it to the standalone note and closes the popover', async () => {
    const href = String.raw`C:\notes\trip(final).pdf`;
    window.location.hash = `#/${NOTE}`;
    const { onNavigate, onClose } = openMarkdownLink('desktop', href);

    const panel = await screen.findByRole('dialog');
    const link = within(panel).getByRole('link', { name: href, exact: true });

    expect.soft(panel).toHaveAccessibleName(`Page link: ${href}`);
    expect.soft(link).not.toHaveAttribute('target');
    expect(link.tabIndex).toBeGreaterThanOrEqual(0);

    await userEvent.click(link);

    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(window.location.hash).toBe(`#/${NOTE}`);
  });

  test('a protocol-relative address keeps its external label without a file action', async () => {
    const href = '//cdn.example.com/lib.js';
    openMarkdownLink('desktop', href);

    const panel = await popover(`External link: ${href}`);

    expect(within(panel).getByText(href, { exact: true })).toBeVisible();
    expect(within(panel).queryByRole('link', { name: href, exact: true })).toBeNull();
  });

  test.each([
    {
      link: 'packing-list.md',
      open: () => openMarkdownLink('desktop', 'packing-list.md'),
      shown: 'packing-list',
    },
    { link: 'photo.jpg', open: () => openMarkdownLink('desktop', 'photo.jpg'), shown: 'photo.jpg' },
    {
      link: '[[packing-list]]',
      open: () => openWikiLink('desktop', 'packing-list'),
      shown: 'packing-list',
    },
    { link: '[[photo.jpg]]', open: () => openWikiLink('desktop', 'photo.jpg'), shown: 'photo.jpg' },
  ])(
    'middle-clicking the name of $link hands it to the link the way a click does',
    async ({ open, shown }) => {
      const { onNavigate } = open();

      await userEvent.click(await screen.findByRole('link', { name: shown }), {
        button: 'middle',
      });

      await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(true, false));
      expect(onNavigate).toHaveBeenCalledOnce();
    },
  );

  test('a reference-style link to another file offers no Edit', async () => {
    openMarkdownLink('desktop', 'packing-list.md', 'full');

    await popover('Page link: packing-list');

    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  });

  test('a reader who cannot edit gets Copy link only', async () => {
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
    openMarkdownLink('desktop', 'packing-list.md');

    await popover('Page link: packing-list');

    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  test.each([
    {
      link: 'photo.jpg',
      open: () => openMarkdownLink('desktop', 'photo.jpg'),
      name: 'Asset reference: photo.jpg',
    },
    {
      link: '[[photo.jpg]]',
      open: () => openWikiLink('desktop', 'photo.jpg'),
      name: 'Asset: photo.jpg',
    },
    {
      link: 'https://example.com/guide',
      open: () => openMarkdownLink('desktop', 'https://example.com/guide'),
      name: 'External link: https://example.com/guide',
    },
    {
      link: '#gear',
      open: () => openMarkdownLink('desktop', '#gear'),
      name: 'Anchor in this page: #gear',
    },
  ])('$link keeps its own label', async ({ open, name }) => {
    open();

    const panel = await popover(name);

    expect(panel).not.toHaveAccessibleDescription();
  });
});

describe('a browser single-file session', () => {
  test.each([
    {
      link: 'packing-list.md',
      open: () => openMarkdownLink('browser', 'packing-list.md'),
      name: 'Page link: packing-list',
    },
    {
      link: '../budget.md',
      open: () => openMarkdownLink('browser', '../budget.md'),
      name: 'Page link: ../budget.md',
    },
    {
      link: 'photo.jpg',
      open: () => openMarkdownLink('browser', 'photo.jpg'),
      name: 'Asset reference: photo.jpg',
    },
    {
      link: '[[packing-list]]',
      open: () => openWikiLink('browser', 'packing-list'),
      name: 'Wiki link: packing-list',
    },
    {
      link: '[[photo.jpg]]',
      open: () => openWikiLink('browser', 'photo.jpg'),
      name: 'Asset: photo.jpg',
    },
  ])(
    'the popover of $link says the link will not open in the browser and offers nothing to follow',
    async ({ open, name }) => {
      open();

      const panel = await screen.findByRole('dialog', { name, description: BROWSER_NOTE });

      expect(screen.getByText(BROWSER_NOTE)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Create page/ })).toBeNull();
      expect(linkName().closest('a')).toBeNull();
      expect(panel).toHaveAccessibleDescription(BROWSER_NOTE);
    },
  );

  test.each([
    { link: 'https://example.com/guide', name: 'External link: https://example.com/guide' },
    { link: '#gear', name: 'Anchor in this page: #gear' },
  ])('the popover of $link adds no note', async ({ link, name }) => {
    openMarkdownLink('browser', link);
    await waitFor(() => expect(readLocalSingleFileHost()).toBe('browser'));

    const panel = await popover(name);

    expect(panel).not.toHaveAccessibleDescription();
    expect(screen.queryByText(BROWSER_NOTE)).toBeNull();
  });

  test('a popover opened before the session is known switches to the single-file presentation without a reload', async () => {
    const held = Promise.withResolvers<Response>();
    const config = serveConfig(() => held.promise);
    openMarkdownLink('not-yet-known', 'packing-list.md');
    await waitFor(() => expect(config.asked()).toBe(1));
    expect(await popover('Page not found: packing-list')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Create page/ })).toBeTruthy();

    held.resolve(configBody(true));

    const panel = await screen.findByRole('dialog', {
      name: 'Page link: packing-list',
      description: BROWSER_NOTE,
    });
    expect(panel).toHaveAccessibleDescription(BROWSER_NOTE);
    expect(screen.queryByRole('button', { name: /Create page/ })).toBeNull();
  });

  test('the note reads in the reader’s language', async () => {
    await act(() => dynamicActivate('fr'));
    openMarkdownLink('browser', 'packing-list.md');

    const panel = await screen.findByRole('dialog', {
      description: (description) => description !== '',
    });

    expect(screen.queryByText(BROWSER_NOTE)).toBeNull();
    expect(panel).not.toHaveAccessibleDescription(BROWSER_NOTE);
    expect(panel).toHaveAccessibleDescription("Ce lien ne s'ouvrira pas dans le navigateur.");
  });
});

describe('a Cloud file share', () => {
  test.each([
    {
      link: '../budget.md',
      open: () => openMarkdownLink('cloud-share', '../budget.md'),
      name: 'Unrecognized link: ../budget.md',
    },
    {
      link: 'photo.jpg',
      open: () => openMarkdownLink('cloud-share', 'photo.jpg'),
      name: 'Asset reference: photo.jpg',
    },
    {
      link: '[[photo.jpg]]',
      open: () => openWikiLink('cloud-share', 'photo.jpg'),
      name: 'Asset: photo.jpg',
    },
  ])('$link keeps its label with no single-file note', async ({ open, name }) => {
    open();

    const panel = await popover(name);

    expect(panel).not.toHaveAccessibleDescription();
    expect(screen.queryByText(BROWSER_NOTE)).toBeNull();
  });
});

describe('a brain window', () => {
  test.each([
    {
      link: 'packing-list.md',
      open: () => openMarkdownLink('brain', 'packing-list.md'),
      name: 'Page not found: packing-list',
    },
    {
      link: '[[packing-list]]',
      open: () => openWikiLink('brain', 'packing-list'),
      name: 'Page not found: packing-list',
    },
  ])('$link to a missing page still offers Create page', async ({ open, name }) => {
    open();

    await popover(name);

    expect(screen.getByRole('button', { name: /Create page/ })).toBeTruthy();
  });

  test('a markdown link above the brain stays unrecognized', async () => {
    openMarkdownLink('brain', '../budget.md');

    expect(await popover('Unrecognized link: ../budget.md')).toBeTruthy();
  });
});
