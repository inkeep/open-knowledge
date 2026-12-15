import { cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
} from '../page-list-cache';
import { toWikiLinkSlug } from './wiki-link-helpers';

const PAGES = new Set(['index', 'notes/acp.daemon', 'notes/roadmap']);
const ASSET_PATHS = new Set(['files/meeting.pdf']);

vi.doMock('../link-preview/use-internal-doc-preview.ts', () => ({
  useInternalDocPreview: () => null,
}));

vi.doMock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => (
    <div data-testid="prop-panel">{children}</div>
  ),
}));

vi.doMock('../../components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      assetPaths: ASSET_PATHS,
      folderPaths: new Set(['notes', 'files']),
      pages: PAGES,
      pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    }),
}));

beforeEach(() => {
  publishListedDocuments({
    index: 'index.md',
    'notes/acp.daemon': 'notes/acp.daemon.md',
    'notes/roadmap': 'notes/roadmap.md',
  });
});

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
});

function makeEditor(target: string): Editor {
  const node = { attrs: { target, alias: null, anchor: null }, nodeSize: 1 };
  return {
    state: { doc: { nodeAt: () => node } },
    view: { dom: document.createElement('div') },
  } as unknown as Editor;
}

async function renderPanel(target: string) {
  const { WikiLinkPropPanel } = await import('./WikiLinkPropPanel');
  const { container } = render(
    <TooltipProvider>
      <WikiLinkPropPanel
        editor={makeEditor(target)}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={() => {}}
        onNavigate={() => true}
      />
    </TooltipProvider>,
  );
  const destination = container.querySelector('[data-slot="wiki-link-prop-panel-text"]');
  return {
    container,
    href: destination?.getAttribute('href') ?? null,
    ariaLabel: container.querySelector('[data-testid="prop-panel"]')?.getAttribute('aria-label'),
  };
}

describe('WikiLinkPropPanel destination', () => {
  test('a target naming a dotted-filename document points at that document', async () => {
    const { href } = await renderPanel('acp.daemon');

    expect(href).toBe('#/notes/acp.daemon.md');
  });

  test('a dot-free bare name still points at its subfolder document', async () => {
    const { href } = await renderPanel('roadmap');

    expect(href).toBe('#/notes/roadmap.md');
  });

  test('a target naming a real asset still points at the asset viewer', async () => {
    const { href } = await renderPanel('meeting.pdf');

    expect(href).toBe('#/__asset__/files/meeting.pdf');
  });

  test('a target naming nothing at all still points at the asset viewer', async () => {
    const { href } = await renderPanel('absent.pdf');

    expect(href).toBe('#/__asset__/absent.pdf');
  });
});

expectPageListDoublesToConform('usePageList');
