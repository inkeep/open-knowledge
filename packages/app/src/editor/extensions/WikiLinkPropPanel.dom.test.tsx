import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { InternalDocPreview } from '../link-preview/internal-doc-preview.ts';

const RESOLVED_DOC = 'guides/install';

const previewHarness: { value: InternalDocPreview } = {
  value: {
    docName: RESOLVED_DOC,
    title: 'Install guide',
    folderPath: 'guides',
    lastEditedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    excerpt: 'Install the CLI and run open-knowledge start to boot the server.',
  },
};

vi.doMock('../link-preview/use-internal-doc-preview.ts', () => ({
  useInternalDocPreview: ({ docName }: { docName: string | null }) =>
    docName ? previewHarness.value : null,
}));

vi.doMock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => (
    <div data-testid="prop-panel">{children}</div>
  ),
}));

let createdDocName = 'created/doc';
vi.doMock('../../lib/create-page', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/create-page')>()),
  createPageFromSeedAndUpdate: async (
    _seed: unknown,
    options: {
      addPage: (d: string, ext?: string, path?: DocumentPath) => void;
      onCreated: (d: string, path: DocumentPath) => void;
    },
  ) => {
    const requestedPath = storedDocumentPath(`${createdDocName}.md`);
    options.addPage(createdDocName, '.md', requestedPath);
    options.onCreated(createdDocName, requestedPath);
    return { docName: createdDocName, requestedPath };
  },
}));

vi.doMock('../../components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      folderPaths: new Set(['guides']),
      pages: new Set([RESOLVED_DOC]),
      pageTitles: new Map([[RESOLVED_DOC, 'Install guide']]),
    }),
}));

afterEach(cleanup);

function makeEditor(target: string): Editor {
  const node = { attrs: { target, alias: null, anchor: null }, nodeSize: 1 };
  return {
    state: { doc: { nodeAt: () => node } },
    view: { dom: document.createElement('div') },
  } as unknown as Editor;
}

async function renderPanel(target: string) {
  const { WikiLinkPropPanel } = await import('./WikiLinkPropPanel');
  return render(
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
}

const { docPathFromHash } = await import('@/lib/doc-hash');

function card(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-slot="internal-doc-preview-card"]');
}

describe('WikiLinkPropPanel — resolved doc renders the doc card', () => {
  test('renders title, folder, and excerpt with an unavailable field omitted', async () => {
    const { container } = await renderPanel(RESOLVED_DOC);

    expect(card(container)).toBeTruthy();
    expect(screen.getByText('Install guide')).toBeTruthy();
    expect(
      container.querySelector('[data-slot="internal-doc-preview-folder"]')?.textContent,
    ).toContain('guides');
    expect(
      container.querySelector('[data-slot="internal-doc-preview-excerpt"]')?.textContent,
    ).toContain('Install the CLI');
    expect(container.querySelector('[data-slot="internal-doc-preview-tags"]')).toBeNull();
    const meta = container.querySelector('[data-slot="internal-doc-preview-meta"]');
    expect(meta?.textContent ?? '').not.toContain('backlink');
  });
});

describe('WikiLinkPropPanel — unresolved target keeps create-page, no card', () => {
  test('an unknown target shows the create-page action and renders no doc card', async () => {
    const { container } = await renderPanel('ghost/missing');

    expect(card(container)).toBeNull();
    expect(container.querySelector('[data-slot="wiki-link-prop-panel-create"]')).toBeTruthy();
    expect(screen.getByText('Create page')).toBeTruthy();
  });
});

describe('WikiLinkPropPanel — creating the missing page navigates to it', () => {
  test('a created name carrying a `#` opens that doc, not a truncation of it', async () => {
    createdDocName = 'ghost/# 2 - Tokens';
    window.location.hash = '#/somewhere-else';
    const { container } = await renderPanel('ghost/# 2 - Tokens');

    const create = container.querySelector('[data-slot="wiki-link-prop-panel-create"]');
    expect(create).toBeTruthy();
    fireEvent.click(create as Element);

    await waitFor(() => {
      expect(docPathFromHash(window.location.hash)).toBe('ghost/# 2 - Tokens.md');
    });
  });
});

expectPageListDoublesToConform('usePageList');
