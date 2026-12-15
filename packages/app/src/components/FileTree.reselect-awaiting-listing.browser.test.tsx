import { type DocumentListEntry, DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { I18nProvider } from '@lingui/react';
import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { showSoleDocument } from '@/editor/page-list-cache';
import { forgetAwaitedListedAddress } from '@/lib/followed-rename-address';
import { i18n } from '@/lib/i18n';
import { renderWithQueryClient } from '@/test-utils/render-with-query-client.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const MODIFIED = '2026-10-25T00:00:00.000Z';

const LISTED: readonly DocumentListEntry[] = [
  {
    kind: 'document',
    docName: 'alpha.md',
    docExt: '.md',
    path: 'alpha.md',
    size: 64,
    modified: MODIFIED,
  },
  {
    kind: 'document',
    docName: 'beta.md',
    docExt: '.md',
    path: 'beta.md',
    size: 64,
    modified: MODIFIED,
  },
].map((entry) => DocumentListEntrySchema.parse(entry));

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
    activeDocName: null,
    activeTarget: null,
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
      pages: new Set(['alpha.md']),
      pageExtensions: new Map([['alpha.md', '.md']]),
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

function rowPaths(): string[] {
  const host = document.querySelector(FILE_TREE_TAG_NAME);
  return [...(host?.shadowRoot?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])].map(
    (item) => item.dataset.itemPath ?? '',
  );
}

function row(path: string): HTMLElement {
  const host = document.querySelector(FILE_TREE_TAG_NAME);
  const found = [
    ...(host?.shadowRoot?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []),
  ].find((item) => item.dataset.itemPath === path);
  if (!found) throw new Error(`No ${path} row`);
  return found;
}

beforeEach(() => {
  window.location.hash = '';
  vi.stubGlobal('fetch', vi.fn(serveListing));
});

afterEach(() => {
  cleanup();
  forgetAwaitedListedAddress();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

test('reselecting the shown page drops the address another page was still waiting on the listing for', async () => {
  renderWithQueryClient(
    <I18nProvider i18n={i18n}>
      <FileTree />
    </I18nProvider>,
  );
  await waitFor(() => expect(rowPaths()).toContain('beta.md'), { timeout: 5_000 });

  fireEvent.click(row('alpha.md'));
  await waitFor(() => expect(window.location.hash).toBe('#/alpha.md'));
  fireEvent.click(row('beta.md'));
  fireEvent.click(row('alpha.md'));
  await waitFor(() => expect(row('alpha.md').getAttribute('aria-selected')).toBe('true'));

  onTestFinished(showSoleDocument('beta.md', storedDocumentPath('beta.md')));
  expect(window.location.hash).toBe('#/alpha.md');
});

expectPageListDoublesToConform('usePageList');
