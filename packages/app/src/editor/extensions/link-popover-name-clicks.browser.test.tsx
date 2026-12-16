import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { act, cleanup, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { FileAccessContext } from '@/cloud-web/file-access';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { documentIndexOf } from '@/editor/document-index';
import { dynamicActivate } from '@/lib/activate-locale';
import { brainScopeFromPath, initializeBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { hashFromStudioDocName } from '@/lib/doc-hash';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { toast } from '@/lib/toast';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { InteractionLayerView } from '../interaction-layer';
import { getInteractionLayer } from '../interaction-layer-host';
import { recordLinkActivations } from '../link-activation-recorder.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const listed = vi.hoisted(() => ({ pageList: undefined as PageList | undefined }));

vi.mock('../../components/PageListContext', () => ({
  usePageList: () => listed.pageList,
  useOptionalPageList: () => listed.pageList,
}));

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}.md`;
const POPOVER_LINK_NAME = '[data-slot$="-prop-panel-text"]';
const LAUNCH_DOCUMENT_ID = generateResourceId('document');

function launchDocument(path: string | null) {
  return {
    kind: 'document',
    id: LAUNCH_DOCUMENT_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
    path,
    title: 'launch',
    documentType: 'markdown',
    size: 0,
    version: 'e1.1',
    executable: false,
    createdAt: '2026-10-07T00:00:00.000Z',
    updatedAt: '2026-10-07T00:00:00.000Z',
  };
}
const liveEditors = new Set<Editor>();

function listPages(names: readonly string[]): void {
  const pages = createTargetNamespace('document', names);
  const pagesBySlug = buildPagesBySlugIndex(pages, toWikiLinkSlug);
  const pagesByBasename = buildPagesByBasenameIndex(pages, toWikiLinkSlug);
  setPageListCache({
    pages,
    documentIndex: documentIndexOf(
      new Map(names.map((name) => [name, storedDocumentPath(`${name}.md`)])),
      true,
    ),
    folderPaths: createTargetNamespace('folder', []),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug,
    pagesByBasename,
  });
  listed.pageList = pageListDouble({ pages, pagesBySlug, pagesByBasename });
}

beforeEach(() => {
  serveLocalBrainBootstrap();
  __resetPageListCacheForTests();
  listPages([NOTE]);
  window.location.hash = NOTE_HASH;
});

afterEach(async () => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  listed.pageList = undefined;
  vi.restoreAllMocks();
  window.location.hash = '';
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

const markdownLink = (href: string) => `[the link](${href})`;
const wikiLink = (target: string) => `[[${target}]]`;

function mountNote(markdown: string, editable: boolean): { host: HTMLElement; editor: Editor } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const extensions = scopeExtensionsToDocument(sharedExtensions, NOTE);
  const editor = new Editor({ element: host, extensions, editable });
  liveEditors.add(editor);
  editor.commands.setContent(
    new MarkdownManager({ extensions }).parse(`See ${markdown} today`, {
      sourcePath: NOTE,
    }) as object,
  );
  const layer = getInteractionLayer(editor);
  renderWithI18n(
    <FileAccessContext value={null}>
      <SingleFileModeProvider>
        <TooltipProvider>
          <BaseToaster />
          <InteractionLayerView store={layer.store} />
        </TooltipProvider>
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
  return { host, editor };
}

async function hoverToPopoverLinkName(
  markdown: string,
  editable = true,
): Promise<HTMLAnchorElement> {
  const { host } = mountNote(markdown, editable);
  const link =
    host.querySelector<HTMLElement>('[data-node-id]') ??
    host.querySelector<HTMLElement>('[data-link]');
  if (link === null) throw new Error(`setup: no link parsed from ${markdown}`);
  await userEvent.hover(link);
  return waitFor(
    () => {
      const name = document.querySelector(POPOVER_LINK_NAME);
      if (!(name instanceof HTMLAnchorElement))
        throw new Error('the popover shows no link name yet');
      return name;
    },
    { timeout: 3000 },
  );
}

const middleClick = { button: 'middle' } as const;
const auxclick = { type: 'auxclick', button: 1 } as const;
const primaryClick = { type: 'click', button: 0 } as const;
const rightClick = { button: 'right' } as const;
const secondaryAuxclick = { type: 'auxclick', button: 2 } as const;

async function releasePendingLinkOpens(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('blur'));
  });
}

function desktopSingleFileWindow() {
  const desktop = installDesktopBridgeStandIn({
    windowKind: 'lone-file',
    answers: { openLink: () => 'opened' },
  });
  onTestFinished(releasePendingLinkOpens);
  return desktop;
}

describe('the link name in a popover in a desktop single-file window', () => {
  test.each([
    {
      gesture: 'a middle-click',
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      click: middleClick,
      fires: auxclick,
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      gesture: 'a middle-click',
      link: 'a parent-folder Markdown link',
      markdown: markdownLink('../budget.md'),
      click: middleClick,
      fires: auxclick,
      sent: { text: '../budget.md', kind: 'markdown' },
    },
    {
      gesture: 'a middle-click',
      link: 'a wiki link',
      markdown: wikiLink('packing-list'),
      click: middleClick,
      fires: auxclick,
      sent: { text: 'packing-list', kind: 'wiki' },
    },
    {
      gesture: 'a plain click',
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      click: {},
      fires: primaryClick,
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      gesture: 'a Cmd/Ctrl-click',
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      click: { modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'] },
      fires: primaryClick,
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
  ] as const)(
    '$gesture on $link hands the text as written to desktop, keeps the browser from opening it and leaves the window on the note',
    async ({ markdown, click, fires, sent }) => {
      const desktop = desktopSingleFileWindow();
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const name = await hoverToPopoverLinkName(markdown);
      const activations = recordLinkActivations(POPOVER_LINK_NAME);

      await userEvent.click(name, click);

      expect(activations()).toEqual([{ ...fires, defaultPrevented: true }]);
      await releasePendingLinkOpens();
      expect(desktop.requests.openLink).toEqual([sent]);
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test.each([
    {
      gesture: 'a Cmd/Ctrl double-click',
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      click: { modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'] },
      presses: 'click',
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      gesture: 'a middle-button double-click',
      link: 'a sibling Markdown link',
      markdown: markdownLink('packing-list.md'),
      click: middleClick,
      presses: 'auxclick',
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      gesture: 'a middle-button double-click',
      link: 'a wiki link',
      markdown: wikiLink('packing-list'),
      click: middleClick,
      presses: 'auxclick',
      sent: { text: 'packing-list', kind: 'wiki' },
    },
  ] as const)(
    '$gesture on $link opens the file once',
    async ({ markdown, click, presses, sent }) => {
      const desktop = desktopSingleFileWindow();
      const name = await hoverToPopoverLinkName(markdown);
      recordLinkActivations(POPOVER_LINK_NAME);
      const pressCounts = recordPressCounts(presses);

      await userEvent.dblClick(name, click);

      await waitFor(() => expect(pressCounts()).toEqual([1, 2]));
      await releasePendingLinkOpens();
      expect(desktop.requests.openLink).toEqual([sent]);
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a right-click on a sibling Markdown link sends nothing to desktop', async () => {
    const desktop = desktopSingleFileWindow();
    const name = await hoverToPopoverLinkName(markdownLink('packing-list.md'));
    const activations = recordLinkActivations(POPOVER_LINK_NAME);

    await userEvent.click(name, rightClick);

    await waitFor(() =>
      expect(activations()).toEqual([{ ...secondaryAuxclick, defaultPrevented: false }]),
    );
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([]);
  });
});

test('a same-page heading link in Skills Studio gives its popover name the Studio address', async () => {
  window.location.hash = hashFromStudioDocName(NOTE);
  const name = await hoverToPopoverLinkName(markdownLink('#details'));

  expect(name.getAttribute('href')).toBe(hashFromStudioDocName(NOTE, 'details'));
});

test('a plain click on a same-page heading link while another page is shown opens the link page at the heading', async () => {
  window.location.hash = '#/plan';
  const name = await hoverToPopoverLinkName(markdownLink('#details'));

  await userEvent.click(name);

  await waitFor(() => expect(window.location.hash).toBe(`#/${NOTE}.md#details`));
});

test('a same-page heading link on a Cloud page address gives its popover name the page address', async () => {
  initializeBrainScope(brainScopeFromPath('/acme/handbook'));
  onTestFinished(() => initializeBrainScope({ brainPath: null }));
  const name = await hoverToPopoverLinkName(markdownLink('#details'));

  expect(name.getAttribute('href')).toBe('/acme/handbook/~/trip-notes.md#details');
});

describe('the link name in a popover in a brain window', () => {
  test.each([
    { name: 'a Markdown link', markdown: markdownLink('packing-list.md') },
    { name: 'a wiki link', markdown: wikiLink('packing-list') },
  ])(
    'a middle-click on $name is left to the browser and sends nothing to desktop',
    async ({ markdown }) => {
      const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
      listPages([NOTE, 'packing-list']);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const name = await hoverToPopoverLinkName(markdown);
      const activations = recordLinkActivations(POPOVER_LINK_NAME);

      await userEvent.click(name, middleClick);

      await waitFor(() =>
        expect(activations()).toEqual([{ ...auxclick, defaultPrevented: false }]),
      );
      expect(name.getAttribute('href')).toBe('#/packing-list.md');
      expect(desktop.requests.openLink).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );
});

test.each([
  { form: 'Markdown', markup: markdownLink, editable: true },
  { form: 'read-only wiki', markup: wikiLink, editable: false },
])(
  'an absolute $form page link previews the authorized destination heading and keeps its URL',
  async ({ markup, editable }) => {
    const origin = pageCloudServer();
    installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
    bindPageAccount('mira');
    onTestFinished(resetPageAccountForTests);
    const beneath = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname !== '/v1/workspaces/studio/brains/destination/documents/content')
        return beneath(input, init);
      const path = url.searchParams.get('path');
      if (
        url.origin !== origin ||
        request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) !== 'mira' ||
        (path !== 'guides/launch.md' && path !== 'guides/launch.mdx')
      )
        return Promise.resolve(new Response(null, { status: 403 }));
      if (path === 'guides/launch.md')
        return Promise.resolve(
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Document not found',
              data: { resource: 'document' },
            },
            { status: 404 },
          ),
        );
      return Promise.resolve(
        Response.json({
          document: launchDocument(path),
          etag: '"sha256-1"',
          content:
            '---\ntitle: Launch checklist\ntags: [release]\n---\n# Launch\n\nOpening paragraph.\n\n## Checks\n\nConfirm the release date with the team.',
        }),
      );
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const href = `${origin}/studio/destination/~/guides/launch.mdx#checks`;
    const name = await hoverToPopoverLinkName(markup(href), editable);
    expect(name.getAttribute('href')).toBe(href);
    const card = () => document.querySelector('[data-slot="internal-doc-preview-card"]');
    await expect.element(page.getByText(/Confirm the release date with the team\./)).toBeVisible();
    expect(card()?.textContent).toContain('Launch checklist');
    expect(card()?.querySelector('[data-slot="internal-doc-preview-tags"]')?.textContent).toBe(
      'release',
    );
    expect(card()?.textContent).not.toMatch(/backlinks?|Edited /);
  },
);

test.each([
  {
    form: 'Markdown',
    markup: (href: string) => `[first](${href}) and [second](${href})`,
    id: 'markId',
  },
  {
    form: 'wiki',
    markup: (href: string) => `${wikiLink(`${href}|first`)} and ${wikiLink(`${href}|second`)}`,
    id: 'nodeId',
  },
] as const)(
  'moving straight between two $form links to the same page reads the destination afresh for the second link',
  async ({ markup, id }) => {
    const origin = pageCloudServer();
    installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
    bindPageAccount('mira');
    onTestFinished(resetPageAccountForTests);
    const beneath = globalThis.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname !== '/v1/workspaces/studio/brains/destination/documents/content')
        return beneath(input, init);
      reads += 1;
      return Promise.resolve(
        Response.json({
          document: launchDocument(url.searchParams.get('path')),
          etag: '"sha256-1"',
          content:
            reads === 1
              ? '# Launch\n\nConfirm the release date with the team.'
              : '# Launch\n\nConfirm the venue with the team.',
        }),
      );
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const href = `${origin}/studio/destination/~/guides/launch.md`;
    await commands.parkPointerOutsideViewport();
    const { host, editor } = mountNote(markup(href), true);
    const [first, second] = host.querySelectorAll<HTMLElement>(
      id === 'markId' ? '[data-mark-id]' : '[data-node-id]',
    );
    if (first === undefined || second === undefined) throw new Error('setup: two links expected');
    expect(first.dataset[id]).not.toBe(second.dataset[id]);
    const store = getInteractionLayer(editor).store;

    for (const opening of [
      { link: first, reads: 1, excerpt: /Confirm the release date with the team\./ },
      { link: second, reads: 2, excerpt: /Confirm the venue with the team\./ },
    ]) {
      await userEvent.hover(opening.link);
      const excerpt = page.getByRole('dialog').getByText(opening.excerpt);
      await expect.element(host).toSatisfy(() => {
        const activeNode = store.getActiveNode();
        expect({ reads, activeNode }).toEqual({
          reads: opening.reads,
          activeNode: opening.link.dataset[id],
        });
        const renderedExcerpt = excerpt.query();
        const previewMessage = `Expected ${opening.excerpt} for ${activeNode} after ${reads} read(s)`;
        expect(renderedExcerpt, previewMessage).not.toBeNull();
        expect(renderedExcerpt, previewMessage).toBeVisible();
        return true;
      });
    }
  },
);
