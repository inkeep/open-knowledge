import { cleanup, screen, within } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { listedEntriesOf } from '@/lib/listed-entry';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem, documentItem, folderItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { WikiLinkPropPanel } from './WikiLinkPropPanel';

vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries: async () => ({
    entries: listedEntriesOf([
      documentItem('index.md'),
      documentItem('notes/acp.daemon.md'),
      documentItem('notes/roadmap.md'),
      folderItem('notes', { hasChildren: true }),
      folderItem('files', { hasChildren: true }),
      assetItem('files/meeting.pdf'),
    ]),
  }),
}));

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    switch (brainApiRoute(input)) {
      case 'documents/content':
        return Promise.resolve(Response.json({ content: 'Preview text.' }));
      case 'links/backlink-counts':
        return Promise.resolve(Response.json({ counts: {} }));
      default:
        return fetch(input, init);
    }
  });
});

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  vi.unstubAllGlobals();
});

function makeEditor(target: string): Editor {
  const node = { attrs: { target, alias: null, anchor: null }, nodeSize: 1 };
  return {
    state: { doc: { nodeAt: () => node } },
    view: { dom: document.createElement('div') },
  } as unknown as Editor;
}

function ListedDestination({ editor }: { editor: Editor }) {
  const { listed, loading } = usePageList();
  if (!listed || loading) return null;
  return (
    <WikiLinkPropPanel
      editor={editor}
      nodeId="wiki-link-under-test"
      getPos={() => 1}
      onClose={() => {}}
      onNavigate={() => true}
    />
  );
}

async function destinationHref(target: string, label = target, hasPreview = false) {
  renderWithI18n(
    <PageListProvider>
      <TooltipProvider>
        <ListedDestination editor={makeEditor(target)} />
      </TooltipProvider>
    </PageListProvider>,
  );

  const panel = await screen.findByRole('dialog');
  const link = await within(panel).findByRole('link', { name: label });
  if (hasPreview) await within(panel).findByText('Preview text.');
  return link.getAttribute('href');
}

describe('WikiLinkPropPanel destination', () => {
  test('a target naming a dotted-filename document points at that document', async () => {
    expect(await destinationHref('acp.daemon', 'acp.daemon', true)).toBe('#/notes/acp.daemon.md');
  });

  test('a dot-free bare name still points at its subfolder document', async () => {
    expect(await destinationHref('roadmap', 'roadmap', true)).toBe('#/notes/roadmap.md');
  });

  test('a target naming a real asset still points at the asset viewer', async () => {
    expect(await destinationHref('meeting.pdf', 'files/meeting.pdf')).toBe(
      '#/__asset__/files/meeting.pdf',
    );
  });

  test('a target naming nothing at all still points at the asset viewer', async () => {
    expect(await destinationHref('absent.pdf')).toBe('#/__asset__/absent.pdf');
  });
});
