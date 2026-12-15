import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageRoutesInPath } from '@/lib/app-route';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { openAssetLinkInNewTab } from '../internal-link-helpers';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const READABLE_BRAIN = '/acme/handbook';
const ID_BRAIN = '/brains/brn_01m858q1d9eadsy79hndwp9m3p';
const PAGE = 'notes/plan';
const PAGES = createTargetNamespace('document', [PAGE, 'plan']);
const FILES = createTargetNamespace('file', [
  'report.pdf',
  'notes/report.pdf',
  'firmware',
  'notes/firmware',
  'board.excalidraw',
  'notes/board.excalidraw',
]);
const startAddress = window.location.href;
const liveEditors = new Set<Editor>();

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  __resetPageListCacheForTests();
  window.history.replaceState(null, '', startAddress);
});

function openCloudPage(brainPath: string, pageAddress: string): void {
  window.history.replaceState(null, '', pageAddress);
  switchBrainScope(brainScopeFromPath(`${brainPath}/`));
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', ['notes']),
    assetPaths: FILES,
    filePaths: FILES,
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
  });
}

type PageContent = { readonly markdown: string } | { readonly pastedHtml: string };

function mountPage(content: PageContent): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const extensions = scopeExtensionsToDocument(sharedExtensions, PAGE);
  const editor = new Editor({ element: host, extensions });
  liveEditors.add(editor);
  editor.commands.setContent(
    'markdown' in content
      ? (new MarkdownManager({ extensions }).parse(`Alpha\n\n${content.markdown}\n\nCharlie\n`, {
          sourcePath: PAGE,
        }) as object)
      : `<p>Alpha</p><p>${content.pastedHtml}</p><p>Charlie</p>`,
  );
  const link = host.querySelector<HTMLElement>('[data-node-id], [data-link], a[href]');
  if (link === null) throw new Error(`setup: no link rendered for ${JSON.stringify(content)}`);
  return link;
}

async function openedAddress(open: MockInstance<typeof window.open>): Promise<string> {
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  const opened = new URL(String(open.mock.calls[0]?.[0]), window.location.href);
  return `${opened.pathname}${opened.hash}`;
}

describe('on a Cloud brain at a readable page address', () => {
  test.each([
    {
      link: '[report.pdf](../report.pdf)',
      content: { markdown: '[report.pdf](../report.pdf)' },
      opens: `${READABLE_BRAIN}/~/report.pdf`,
      never: `${READABLE_BRAIN}/~/notes/report.pdf`,
    },
    {
      link: '[report.pdf](report.pdf)',
      content: { markdown: '[report.pdf](report.pdf)' },
      opens: `${READABLE_BRAIN}/~/notes/report.pdf`,
      never: `${READABLE_BRAIN}/~/report.pdf`,
    },
    {
      link: '[firmware](../firmware)',
      content: { markdown: '[firmware](../firmware)' },
      opens: `${READABLE_BRAIN}/~/firmware`,
      never: `${READABLE_BRAIN}/~/notes/firmware`,
    },
    {
      link: '[board.excalidraw](../board.excalidraw)',
      content: { markdown: '[board.excalidraw](../board.excalidraw)' },
      opens: `${READABLE_BRAIN}/~/board.excalidraw`,
      never: `${READABLE_BRAIN}/~/notes/board.excalidraw`,
    },
    {
      link: 'a pasted wiki embed of notes/report.pdf',
      content: { pastedHtml: '<a data-wiki-embed data-target="notes/report.pdf"></a>' },
      opens: `${READABLE_BRAIN}/~/notes/report.pdf`,
      never: `${READABLE_BRAIN}/~/report.pdf`,
    },
  ] as const)(
    'a Cmd/Ctrl-click on $link on notes/plan opens a new tab at $opens',
    async ({ content, opens, never }) => {
      openCloudPage(READABLE_BRAIN, `${READABLE_BRAIN}/~/notes/plan`);
      expect(isCloudBrain()).toBe(true);
      expect(pageRoutesInPath()).toBe(true);
      const element = mountPage(content);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);

      await userEvent.click(element, { modifiers: ['ControlOrMeta'] });

      const address = await openedAddress(open);
      expect(address).not.toMatch(new RegExp(`^${READABLE_BRAIN}/~/notes/plan(#|$)`));
      expect(address).not.toBe(never);
      expect(address).toBe(opens);
    },
  );

  test('the file context menu’s Open in new tab opens the root file', async () => {
    openCloudPage(READABLE_BRAIN, `${READABLE_BRAIN}/~/notes/plan`);
    expect(pageRoutesInPath()).toBe(true);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    openAssetLinkInNewTab({
      url: new URL(assetHref('report.pdf'), window.location.href).href,
      brainRelPath: 'report.pdf',
      ext: 'pdf',
      title: 'report.pdf',
    });

    expect(await openedAddress(open)).toBe(`${READABLE_BRAIN}/~/report.pdf`);
  });
});

describe('on a Cloud brain at an id address, where page routes stay in the hash', () => {
  test('a Cmd/Ctrl-click on [report.pdf](../report.pdf) opens the asset route in the hash', async () => {
    openCloudPage(ID_BRAIN, `${ID_BRAIN}/#/notes/plan`);
    expect(isCloudBrain()).toBe(true);
    expect(pageRoutesInPath()).toBe(false);
    const element = mountPage({ markdown: '[report.pdf](../report.pdf)' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    await userEvent.click(element, { modifiers: ['ControlOrMeta'] });

    expect(await openedAddress(open)).toBe(`${ID_BRAIN}/#/__asset__/report.pdf`);
  });
});

describe('on the local web host', () => {
  test('a Cmd/Ctrl-click on [report.pdf](../report.pdf) on notes/plan opens the served root file', async () => {
    window.history.replaceState(null, '', '/#/notes/plan');
    __resetPageListCacheForTests();
    setPageListCache({
      pages: PAGES,
      folderPaths: createTargetNamespace('folder', ['notes']),
      assetPaths: FILES,
      filePaths: FILES,
      pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    });
    expect(isCloudBrain()).toBe(false);
    const element = mountPage({ markdown: '[report.pdf](../report.pdf)' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    await userEvent.click(element, { modifiers: ['ControlOrMeta'] });

    expect(await openedAddress(open)).toBe('/report.pdf');
  });

  test('a Cmd/Ctrl-click on [report.pdf](report.pdf) on notes/plan opens the served file beside the note', async () => {
    window.history.replaceState(null, '', '/#/notes/plan');
    __resetPageListCacheForTests();
    setPageListCache({
      pages: PAGES,
      folderPaths: createTargetNamespace('folder', ['notes']),
      assetPaths: FILES,
      filePaths: FILES,
      pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    });
    const element = mountPage({ markdown: '[report.pdf](report.pdf)' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    await userEvent.click(element, { modifiers: ['ControlOrMeta'] });

    expect(await openedAddress(open)).toBe('/notes/report.pdf');
  });
});
