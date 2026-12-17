import { type DocumentListEntry, DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { I18nProvider } from '@lingui/react';
import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { i18n } from '@/lib/i18n';
import { renderWithQueryClient } from '@/test-utils/render-with-query-client.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';

const MODIFIED = '2026-10-25T00:00:00.000Z';

function storedFile(path: string, extension: string) {
  return {
    kind: 'asset',
    path,
    assetExt: extension,
    mediaKind: null,
    size: 64,
    modified: MODIFIED,
    referencedBy: [],
  };
}

const LISTED: readonly DocumentListEntry[] = [
  storedFile('LICENSE', 'file'),
  storedFile('notes.txt', 'txt'),
  { kind: 'folder', path: 'bare', size: 0, modified: MODIFIED, hasChildren: true },
  storedFile('bare/Makefile', 'file'),
  {
    kind: 'document',
    documentPath: 'bare/page.md',
    docExt: '.md',
    path: 'bare/page.md',
    size: 64,
    modified: MODIFIED,
  },
].map((entry) => DocumentListEntrySchema.parse(entry));

let activePath: string | null = null;
let openDocument: ResolvedNavigationTarget | null = null;

async function serveListing(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const namespaceRequest = parseNamespaceRequest(url, init);
  if (namespaceRequest) return namespaceListingResponse(namespaceRequest, LISTED);
  if (/\/v1\/brains\/[^/]+$/.test(url)) {
    return Response.json({
      kind: 'local',
      id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'Notes',
      folder: '/tmp/ok',
    });
  }
  return Response.json({ ok: true });
}

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath,
    activeTarget: openDocument,
    closeTabs: vi.fn(() => {}),
    closeDocument: vi.fn(() => {}),
    isNewTabActive: false,
    openTarget: vi.fn(() => {}),
    prewarm: () => {},
    reconcileLocalRemoval: vi.fn(async () => {}),
    reconcileLocalRename: vi.fn(async () => {}),
  }),
}));
vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      addPage: vi.fn(() => {}),
      filePaths: new Set(['LICENSE', 'notes.txt', 'bare/Makefile']),
    }),
}));
vi.doMock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: vi.fn(() => {}) }),
}));
vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({
    projectLocalBinding: null,
    merged: { appearance: { sidebar: {} } },
  }),
}));
vi.doMock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.doMock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
}));

const { FileTree } = await import('./FileTree');

function treeRows(): HTMLElement[] {
  const host = document.querySelector(FILE_TREE_TAG_NAME);
  return [...(host?.shadowRoot?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])];
}

function rowPaths(): string[] {
  return treeRows().map((row) => row.dataset.itemPath ?? '');
}

function selectedRowPaths(): string[] {
  return treeRows()
    .filter((row) => row.getAttribute('aria-selected') === 'true')
    .map((row) => row.dataset.itemPath ?? '');
}

function LocalizedTree() {
  return (
    <I18nProvider i18n={i18n}>
      <FileTree />
    </I18nProvider>
  );
}

describe('FileTree on a host that opens text files by name marks the open document row', () => {
  beforeEach(() => {
    activePath = null;
    openDocument = null;
    window.location.hash = '';
    vi.stubGlobal('fetch', vi.fn(serveListing));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  test.each(['LICENSE', 'bare/Makefile', 'notes.txt'])(
    'the open text document %s, which the tree lists as a file, is the selected row',
    async (documentPath) => {
      expect(brainCapabilities().textDocuments).toBe('by-name');
      const view = renderWithQueryClient(<LocalizedTree />);

      await waitFor(() => expect(rowPaths()).toContain('bare/'));
      const folder = treeRows().find((row) => row.dataset.itemPath === 'bare/');
      if (documentPath.startsWith('bare/')) {
        if (!folder) throw new Error('The bare folder row did not mount');
        await userEvent.click(folder);
      }

      await waitFor(() => expect(rowPaths()).toContain(documentPath), { timeout: 5_000 });
      activePath = documentPath;
      openDocument = documentPath.endsWith('.txt')
        ? { kind: 'doc', target: documentPath, documentPath }
        : { kind: 'missing', target: documentPath };
      view.rerender(<LocalizedTree />);
      expect(rowPaths()).not.toContain(`${documentPath}.md`);
      await waitFor(() => expect(selectedRowPaths()).toEqual([documentPath]));
    },
  );
});

expectPageListDoublesToConform('usePageList');
