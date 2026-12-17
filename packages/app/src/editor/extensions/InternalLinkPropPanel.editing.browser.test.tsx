import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices, waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { toast } from '@/lib/toast';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

type CurrentMarkInfo = {
  id: string;
  markType: string;
  attrs: { href: string; linkStyle?: string };
  from: number;
  to: number;
};

let currentMarkInfo: CurrentMarkInfo | null = {
  id: 'm1',
  markType: 'link',
  attrs: { href: '' },
  from: 0,
  to: 4,
};

const pageListHarness: {
  pages: ReadonlySet<string>;
  pagesBySlug: Map<string, string>;
  pagesByBasename: Map<string, string>;
} = {
  pages: new Set<string>(),
  pagesBySlug: new Map<string, string>(),
  pagesByBasename: new Map<string, string>(),
};

const pageListValue = () => pageListDouble({ ...pageListHarness });

vi.mock('../../components/PageListContext', () => ({
  usePageList: pageListValue,
  useOptionalPageList: pageListValue,
}));

vi.mock('./mark-interaction-bridge', () => ({
  getCurrentMarkInfo: () => currentMarkInfo,
}));

vi.mock('./use-headings', () => ({
  useHeadings: () => [],
}));

let createdPath = 'created/doc.md';
let createRefusal: Error | null = null;
vi.mock('../../lib/create-page', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/create-page')>()),
  createPageFromSeedAndUpdate: async (
    _seed: unknown,
    options: {
      addPage: (path: DocumentPath) => void;
      onCreated: (path: DocumentPath) => void;
    },
  ) => {
    if (createRefusal !== null) throw createRefusal;
    const path = storedDocumentPath(createdPath);
    options.addPage(path);
    options.onCreated(path);
    return { path };
  },
}));

vi.mock('../../components/InteractionPropPanel', () => ({
  InteractionPropPanel: ({ children }: { children: ReactNode }) => (
    <div data-testid="prop-panel">{children}</div>
  ),
}));

const { InternalLinkPropPanel } = await import('./InternalLinkPropPanel');
const { _resetPendingLinkEditForTest, setPendingLinkEdit } = await import('./link-edit-autoopen');
const { docPathFromHash } = await import('@/lib/doc-hash');
const { CreatePageFailure } = await import('../../lib/create-page');

function makeEditor(
  options: {
    onDeleteRange?: (range: { from: number; to: number }) => void;
    onUpdateAttributes?: (markType: string, attrs: Record<string, unknown>) => void;
  } = {},
): Editor {
  const chain = {
    focus: () => chain,
    setTextSelection: () => chain,
    extendMarkRange: () => chain,
    deleteRange: (range: { from: number; to: number }) => {
      options.onDeleteRange?.(range);
      return chain;
    },
    updateAttributes: (markType: string, attrs: Record<string, unknown>) => {
      options.onUpdateAttributes?.(markType, attrs);
      return chain;
    },
    run: () => true,
  };

  return {
    state: {
      doc: {
        textBetween: () => 'link',
      },
    },
    chain: () => chain,
    view: {
      dom: document.createElement('div'),
    },
  } as unknown as Editor;
}

beforeEach(() => {
  switchBrainScope({ brainPath: null });
  routePublicApiRequests(window, async (_scope, input, init) => {
    const url = new URL(input, window.location.origin);
    if (url.pathname.endsWith('/documents/content'))
      return Response.json(documentContent(url.searchParams.get('path') ?? '', 'Preview content.'));
    if (url.pathname.endsWith('/links/backlink-counts')) {
      const { paths } = JSON.parse(String(init.body)) as { paths: string[] };
      return Response.json({ counts: Object.fromEntries(paths.map((path) => [path, 2])) });
    }
    throw new Error(`Unexpected preview request: ${url.pathname}`);
  });
  publishListedDocuments(['targets/Case Sensitive.md', 'targets/reference.md']);
});

afterEach(async () => {
  toast.clearAll();
  await waitForToastRemovals();
  createRefusal = null;
  cleanup();
  switchBrainScope({ brainPath: null });
  _resetPendingLinkEditForTest();
  currentMarkInfo = {
    id: 'm1',
    markType: 'link',
    attrs: { href: '' },
    from: 0,
    to: 4,
  };
  pageListHarness.pages = new Set<string>();
  pageListHarness.pagesBySlug = new Map<string, string>();
  pageListHarness.pagesByBasename = new Map<string, string>();
});

describe('InternalLinkPropPanel', () => {
  test('renders nothing for empty-href link with no pending edit', () => {
    const { container } = render(
      <InternalLinkPropPanel
        editor={makeEditor()}
        nodeId="m1"
        sourceDocumentPath="notes/source"
        onClose={() => {}}
        onNavigate={() => false}
      />,
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  test('auto-opens edit dialog when panel mounts for a pending empty-href link', async () => {
    setPendingLinkEdit('m1');

    render(
      <InternalLinkPropPanel
        editor={makeEditor()}
        nodeId="m1"
        sourceDocumentPath="notes/source"
        onClose={() => {}}
        onNavigate={() => false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeDefined();
    });
    expect(screen.getByText('Edit markdown link')).toBeDefined();
  });

  test('deletes the pending empty-href placeholder when the edit dialog is canceled', async () => {
    const deleteRange = vi.fn((_range: { from: number; to: number }) => {});
    const onClose = vi.fn(() => {});
    setPendingLinkEdit('m1');

    render(
      <InternalLinkPropPanel
        editor={makeEditor({ onDeleteRange: deleteRange })}
        nodeId="m1"
        sourceDocumentPath="notes/source"
        onClose={onClose}
        onNavigate={() => false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(deleteRange).toHaveBeenCalledWith({ from: 0, to: 4 });
      expect(onClose).toHaveBeenCalled();
    });
  });

  test('does not delete the pending mark when the edit dialog saves a URL', async () => {
    const deleteRange = vi.fn((_range: { from: number; to: number }) => {});
    const onClose = vi.fn(() => {});
    const updateAttributes = vi.fn((_markType: string, attrs: Record<string, unknown>) => {
      if (!currentMarkInfo) return;
      currentMarkInfo = {
        ...currentMarkInfo,
        attrs: { href: typeof attrs.href === 'string' ? attrs.href : '' },
      };
    });
    setPendingLinkEdit('m1');

    render(
      <TooltipProvider>
        <InternalLinkPropPanel
          editor={makeEditor({ onDeleteRange: deleteRange, onUpdateAttributes: updateAttributes })}
          nodeId="m1"
          sourceDocumentPath="notes/source"
          onClose={onClose}
          onNavigate={() => false}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeDefined();
    });

    fireEvent.change(screen.getByRole('combobox', { name: 'Link target' }), {
      target: { value: 'https://example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(updateAttributes).toHaveBeenCalledWith('link', { href: 'https://example.com' });
    });
    expect(deleteRange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  test('closes without deleting when the pending mark was already removed remotely', async () => {
    const deleteRange = vi.fn((_range: { from: number; to: number }) => {});
    const onClose = vi.fn(() => {});
    setPendingLinkEdit('m1');

    render(
      <InternalLinkPropPanel
        editor={makeEditor({ onDeleteRange: deleteRange })}
        nodeId="m1"
        sourceDocumentPath="notes/source"
        onClose={onClose}
        onNavigate={() => false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeDefined();
    });

    currentMarkInfo = null;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(deleteRange).not.toHaveBeenCalled();
  });

  test('navigates a tolerant-case fallback without offering Create page', async () => {
    currentMarkInfo = {
      id: 'm1',
      markType: 'link',
      attrs: { href: 'targets/case-sensitive' },
      from: 0,
      to: 4,
    };
    pageListHarness.pages = new Set(['targets/Case Sensitive.md']);
    pageListHarness.pagesBySlug = new Map([
      ['targets-case-sensitive', 'targets/Case Sensitive.md'],
    ]);

    const { container } = render(
      <TooltipProvider>
        <InternalLinkPropPanel
          editor={makeEditor()}
          nodeId="m1"
          sourceDocumentPath="all-link-types"
          onClose={() => {}}
          onNavigate={() => true}
        />
      </TooltipProvider>,
    );

    await screen.findByText('Preview content.');
    await screen.findByText('2 backlinks');
    expect(container.querySelector('[data-slot="internal-link-prop-panel-create"]')).toBeNull();
    expect(
      container.querySelector('[data-slot="internal-link-prop-panel-text"]')?.getAttribute('href'),
    ).toBe('#/targets/Case%20Sensitive.md');
  });

  test('creating a missing page navigates to the created doc, not past its `#`', () => {
    createdPath = 'targets/# 2 - Tokens.md';
    currentMarkInfo = {
      id: 'm1',
      markType: 'link',
      attrs: { href: 'targets/# 2 - Tokens' },
      from: 0,
      to: 4,
    };
    pageListHarness.pages = new Set();
    pageListHarness.pagesBySlug = new Map();
    window.location.hash = '#/somewhere-else';

    const { container } = render(
      <TooltipProvider>
        <InternalLinkPropPanel
          editor={makeEditor()}
          nodeId="m1"
          sourceDocumentPath="all-link-types"
          onClose={() => {}}
          onNavigate={() => true}
        />
      </TooltipProvider>,
    );

    const create = container.querySelector('[data-slot="internal-link-prop-panel-create"]');
    expect(create).not.toBeNull();
    fireEvent.click(create as Element);

    return waitFor(() => {
      expect(docPathFromHash(window.location.hash)).toBe('targets/# 2 - Tokens.md');
    });
  });

  test('creating a missing page while the workspace is out of storage for documents shows the out-of-storage notice', async () => {
    createRefusal = new CreatePageFailure({ kind: 'http', status: 507, outOfStorage: true });
    currentMarkInfo = {
      id: 'm1',
      markType: 'link',
      attrs: { href: 'targets/missing' },
      from: 0,
      to: 4,
    };
    pageListHarness.pages = new Set();

    const { container } = render(
      <TooltipProvider>
        <InternalLinkPropPanel
          editor={makeEditor()}
          nodeId="m1"
          sourceDocumentPath="all-link-types"
          onClose={() => {}}
          onNavigate={() => true}
        />
        <BaseToaster />
      </TooltipProvider>,
    );

    const create = container.querySelector('[data-slot="internal-link-prop-panel-create"]');
    expect(create).not.toBeNull();
    fireEvent.click(create as Element);

    await waitFor(() =>
      expect(shownNotices().map((shown) => shown.title)).toEqual([
        'This workspace is out of storage',
      ]),
    );
  });

  test('reference-style links preserve navigation without offering a lossy destination edit', async () => {
    currentMarkInfo = {
      id: 'm1',
      markType: 'link',
      attrs: { href: '/targets/reference', linkStyle: 'full' },
      from: 0,
      to: 4,
    };
    pageListHarness.pages = createTargetNamespace('document', ['targets/reference.md']);
    const onNavigate = vi.fn(() => true);
    const onClose = vi.fn(() => {});

    const { container } = render(
      <TooltipProvider>
        <InternalLinkPropPanel
          editor={makeEditor()}
          nodeId="m1"
          sourceDocumentPath="notes/source"
          onClose={onClose}
          onNavigate={onNavigate}
        />
      </TooltipProvider>,
    );

    await screen.findByText('Preview content.');
    await screen.findByText('2 backlinks');
    expect(container.querySelector('[data-slot="internal-link-prop-panel-edit"]')).toBeNull();
    const destination = screen.getByRole('link', { name: 'targets/reference' });
    expect(destination.getAttribute('href')).toBe('#/targets/reference.md');

    fireEvent.click(destination);
    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(onClose).toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
