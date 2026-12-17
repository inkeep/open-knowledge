import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { toast } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'guides', size: 0, modified: '2026-11-04T00:00:00.000Z' },
  {
    kind: 'document',
    documentPath: 'guides/onboarding.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'handbook.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
];

const writes: string[] = [];
let listing: FileEntry[] = DOCUMENTS;

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: 'handbook.md',
    activeTarget: { kind: 'doc', target: 'handbook.md', documentPath: 'handbook.md' },
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: () => {},
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({
  cancelHoverPrewarm: () => {},
  scheduleHoverPrewarm: () => {},
}));

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const namespaceRequest = parseNamespaceRequest(request.url, init);
  if (namespaceRequest)
    return Promise.resolve(
      namespaceListingResponse(namespaceRequest, listingOf(listing).entries, { revision: 1 }),
    );
  if (request.method === 'GET') return Promise.resolve(Response.json({}));
  const path = new URL(request.url).pathname;
  writes.push(`${request.method} ${path}`);
  if (request.method === 'POST' && path.endsWith('createPage')) {
    const created = sentFileChange<{ path: string }>(init?.body).path;
    return Promise.resolve(Response.json({ documentPath: created }));
  }
  return Promise.resolve(Response.json({ code: 'FORBIDDEN', message: 'Refused' }, { status: 403 }));
}

beforeEach(() => {
  writes.length = 0;
  listing = DOCUMENTS;
  vi.stubGlobal('fetch', vi.fn(answer));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the file tree has not rendered');
  return root;
}

async function rowFor(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const row = [...treeRoot().querySelectorAll<HTMLElement>('[data-item-path]')].find(
      (candidate) => candidate.textContent?.includes(name),
    );
    if (!row) throw new Error(`no row for ${name}`);
    return row;
  });
}

function renderTreeAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithPersonalSettings(
    <TooltipProvider>
      <div className="flex h-96 w-72 flex-col">
        <FileTree />
      </div>
    </TooltipProvider>,
  );
}

async function mountTreeAs(role: 'viewer' | 'editor') {
  renderTreeAs(role);
  return rowFor('handbook');
}

async function openMenuOn(name: string, role: 'viewer' | 'editor'): Promise<string[]> {
  await mountTreeAs(role);
  await userEvent.click(await rowFor(name), { button: 'right' });
  const menu = await screen.findByRole('menu');
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '');
}

const CHANGES = /^(Duplicate|Rename|Delete|New file|New folder)/;

describe('the file tree right-click menu for each brain role', () => {
  test('a Brain Viewer is offered nothing that creates or changes files on a page', async () => {
    const items = await openMenuOn('handbook', 'viewer');

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Viewer is offered nothing that creates or changes files on a folder', async () => {
    const items = await openMenuOn('guides', 'viewer');

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Editor can duplicate, rename and delete a page', async () => {
    const items = await openMenuOn('handbook', 'editor');

    expect(items).toEqual(expect.arrayContaining(['Duplicate', 'Rename', 'Delete']));
  });

  test('a Brain Editor can create a file or a folder in a folder', async () => {
    const items = await openMenuOn('guides', 'editor');

    expect(items.some((item) => item.startsWith('New file'))).toBe(true);
    expect(items.some((item) => item.startsWith('New folder'))).toBe(true);
  });
});

async function focusRowAs(role: 'viewer' | 'editor'): Promise<HTMLElement> {
  const row = await mountTreeAs(role);
  row.focus();
  await waitFor(() => expect(treeRoot().activeElement).toBe(row));
  return row;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe('file tree keyboard shortcuts for a Brain Editor', () => {
  test('F2 starts renaming the focused row', async () => {
    await focusRowAs('editor');
    await userEvent.keyboard('{F2}');
    await waitFor(() =>
      expect(treeRoot().querySelector('input[data-item-rename-input]')).not.toBeNull(),
    );
  });

  test('Delete asks to confirm deleting the focused row', async () => {
    await focusRowAs('editor');
    await userEvent.keyboard('{Delete}');
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  test('Duplicate sends a copy of the focused row', async () => {
    await focusRowAs('editor');
    await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
    await waitFor(() => expect(writes.some((write) => write.includes('duplicate'))).toBe(true));
  });

  test('a keydown that carries no key, as browser autofill sends, raises no error and changes nothing', async () => {
    const row = await focusRowAs('editor');
    const errors: unknown[] = [];
    const recordError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener('error', recordError);
    row.dispatchEvent(new Event('keydown', { bubbles: true, composed: true, cancelable: true }));
    window.removeEventListener('error', recordError);

    expect(errors).toEqual([]);
    await nextFrame();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(writes).toEqual([]);

    await userEvent.keyboard('{Delete}');
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });
});

describe('file tree keyboard shortcuts for a Brain Viewer', () => {
  test('F2 does not start renaming', async () => {
    await focusRowAs('viewer');
    await userEvent.keyboard('{F2}');
    await nextFrame();
    expect(treeRoot().querySelector('input[data-item-rename-input]')).toBeNull();
  });

  test('Delete asks nothing and deletes nothing', async () => {
    await focusRowAs('viewer');
    await userEvent.keyboard('{Delete}');
    await nextFrame();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(writes).toEqual([]);
  });

  test('Duplicate sends nothing', async () => {
    await focusRowAs('viewer');
    await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(writes).toEqual([]);
  });
});

describe('Create your first file in a brain with no files, for each brain role', () => {
  test('a Brain Viewer sees that the brain has no files, with no way offered to create one', async () => {
    listing = [];
    renderTreeAs('viewer');

    await expect.element(page.getByText('No files yet.', { exact: true })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create your first file' })).toBeNull();
    expect(writes).toEqual([]);
  });

  test('a Brain Editor who clicks it and confirms the name sends the request that creates the file, with no refusal', async () => {
    const refused = vi.spyOn(toast, 'show');
    listing = [];
    renderTreeAs('editor');

    await userEvent.click(await screen.findByRole('button', { name: 'Create your first file' }));
    const naming = page.getByRole('textbox', { name: 'Rename Untitled.md', exact: true });
    await expect.element(naming).toBeVisible();
    expect(writes).toEqual([]);
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(writes.some((write) => write.startsWith('POST '))).toBe(true));
    await expect.element(naming).not.toBeInTheDocument();
    expect(refused.mock.calls.map(([notice]) => notice.title)).not.toContain(
      'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.',
    );
  });
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
