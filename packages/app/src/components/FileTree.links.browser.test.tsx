import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { BROKEN_LINK_DECORATION_ICON_ID, LINK_DECORATION_ICON_ID } from './file-tree-icon-sprite';
import { fixtureId, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const rig = vi.hoisted(() => ({
  openTarget: vi.fn((_target: unknown) => {}),
  addPage: vi.fn((_documentPath: string) => {}),
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: null,
    activeTarget: null,
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: rig.openTarget,
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', async () => {
  const { pageListDouble } = await import('./page-list-double.test-helper');
  return { usePageList: () => pageListDouble({ addPage: rig.addPage }) };
});
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));

const { FileTree } = await import('./FileTree');

function SizedTree() {
  return (
    <div style={{ width: '18rem', height: '24rem', display: 'flex', flexDirection: 'column' }}>
      <FileTree />
    </div>
  );
}

const MODIFIED = '2026-11-01T00:00:00.000Z';

const stamps = {
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  createdAt: MODIFIED,
  updatedAt: MODIFIED,
};

function folderItem(path: string) {
  return { kind: 'folder', id: fixtureId('folder', path), path, ...stamps, hasChildren: true };
}

function pageItem(path: string) {
  return {
    kind: 'document',
    id: fixtureId('document', path),
    path,
    ...stamps,
    title: path,
    documentType: 'markdown',
    size: 1,
    historyBytes: 0,
    version: 'e.1',
    executable: false,
  };
}

function link(path: string, linkTarget: string, resolved: Record<string, string> | null) {
  return { kind: 'symlink', id: fixtureId('symlink', path), path, ...stamps, linkTarget, resolved };
}

const DOCS_FOLDER = { kind: 'folder', folderId: fixtureId('folder', 'docs') };

const LONG_LINK_NAMES = [
  'architecture-ceiling-stress-notes-x',
  'architecture-ceiling-stress-for-transport-memory-under-sustained-load',
];

let folderRevision = 1;

const FOLDERS: Record<string, readonly unknown[]> = {
  '': [
    folderItem('docs'),
    link('notes', 'docs', DOCS_FOLDER),
    ...LONG_LINK_NAMES.map((name) => link(name, 'docs', DOCS_FOLDER)),
    link('CLAUDE.md', 'docs/a.md', {
      kind: 'document',
      documentId: fixtureId('document', 'docs/a.md'),
    }),
    link('gone', 'missing', null),
    link('guide.md', 'shelf/guide', { kind: 'collection', id: fixtureId('folder', 'shelf/guide') }),
    pageItem('guide.mdx'),
    link('plan', 'shelf/plan', { kind: 'collection', id: fixtureId('folder', 'shelf/plan') }),
  ],
  docs: [pageItem('docs/a.md')],
  notes: [pageItem('docs/a.md')],
};

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    'http://localhost',
  );
  if (/\/v1\/brains\/[^/]+\/files$/.test(url.pathname)) {
    const items = FOLDERS[parseNamespaceRequest(url.href)?.parentPath ?? ''] ?? [];
    return Response.json({ items, nextCursor: null, folderRevision: String(folderRevision) });
  }
  if (/\/v1\/brains\/[^/]+\/folders\/revisions$/.test(url.pathname)) {
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { folderIds?: string[] }) : {};
    return Response.json({
      items: (body.folderIds ?? []).map((folderId) => ({
        folderId,
        revision: String(folderRevision),
      })),
    });
  }
  if (/^\/v1\/brains\/[^/]+$/.test(url.pathname)) {
    return Response.json({
      kind: 'local',
      id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'Notes',
      folder: '/tmp/ok',
    });
  }
  return Response.json({ ok: true });
}

const ROW_TIMEOUT = { timeout: 10_000 };

function row(path: string): HTMLElement | null {
  return (
    document
      .querySelector(FILE_TREE_TAG_NAME)
      ?.shadowRoot?.querySelector<HTMLElement>(
        `[role="treeitem"][data-item-path="${CSS.escape(path)}"]`,
      ) ?? null
  );
}

async function settledRow(path: string): Promise<HTMLElement> {
  try {
    return await vi.waitUntil(() => row(path), ROW_TIMEOUT);
  } catch {
    const shown = [
      ...(document
        .querySelector(FILE_TREE_TAG_NAME)
        ?.shadowRoot?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []),
    ].map((item) => item.dataset.itemPath);
    throw new Error(`No ${path} row among ${JSON.stringify(shown)}`);
  }
}

function deletesSent(): string[] {
  return vi
    .mocked(fetch)
    .mock.calls.filter(
      ([input, init]) =>
        (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'DELETE',
    )
    .map(([input]) => new URL(String(input instanceof Request ? input.url : input)).pathname);
}

function noticeCounter(text: string): () => number {
  const shown = new Set<Element>();
  const record = () => {
    for (const content of document.querySelectorAll('[data-slot="toast-content"]'))
      if (content.textContent?.includes(text)) shown.add(content);
  };
  const observer = new MutationObserver(record);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    record();
    return shown.size;
  };
}

function openedTargets(): unknown[] {
  return rig.openTarget.mock.calls.map(([target]) => (target as { target?: unknown }).target);
}

function throughBrainApi() {
  setBrainRuntime(true);
  onTestFinished(() => setBrainRuntime(false));
}

async function confirmLinkDelete(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
  await vi.waitUntil(() => deletesSent().length > 0, ROW_TIMEOUT);
}

function decorationOf(rowElement: HTMLElement): { title: string | null; icon: string | null } {
  const section = rowElement.querySelector('[data-item-section="decoration"]');
  return {
    title: section?.querySelector('[title]')?.getAttribute('title') ?? null,
    icon: section?.querySelector('use')?.getAttribute('href') ?? null,
  };
}

function linkIconBox(rowElement: HTMLElement): DOMRect {
  const icon = rowElement.querySelector('[data-item-section="decoration"] svg');
  if (icon === null) throw new Error(`no link icon on ${rowElement.dataset.itemPath}`);
  return icon.getBoundingClientRect();
}

function nameBox(rowElement: HTMLElement): DOMRect {
  const content = rowElement.querySelector('[data-item-section="content"]');
  if (content === null) throw new Error(`no name on ${rowElement.dataset.itemPath}`);
  return content.getBoundingClientRect();
}

describe('the file tree on a brain with links', () => {
  beforeEach(() => {
    window.location.hash = '';
    rig.openTarget.mockClear();
    rig.addPage.mockClear();
    vi.stubGlobal('fetch', vi.fn(serve));
  });

  afterEach(() => {
    cleanup();
    toast.clearAll();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  test('shows each link with a link icon and its target, and a broken link as broken', async () => {
    renderWithPersonalSettings(<SizedTree />);

    const folderLink = decorationOf(await settledRow('notes/'));
    expect(folderLink.title).toBe('Symlink to docs');
    expect(folderLink.icon).toContain(LINK_DECORATION_ICON_ID);
    const pageLink = decorationOf(await settledRow('CLAUDE.md'));
    expect(pageLink.title).toBe('Symlink to docs/a.md');
    expect(pageLink.icon).toContain(LINK_DECORATION_ICON_ID);
    const broken = decorationOf(await settledRow('gone'));
    expect(broken.title).toBe('Broken symlink to missing');
    expect(broken.icon).toContain(BROKEN_LINK_DECORATION_ICON_ID);
    expect(decorationOf(await settledRow('docs/')).title).toBeNull();
  });

  test('shows a link icon at the same size however long the link name is', async () => {
    renderWithPersonalSettings(<SizedTree />);

    const reference = linkIconBox(await settledRow('notes/'));
    expect(reference.width).toBeGreaterThan(0);
    for (const name of LONG_LINK_NAMES) {
      const longRow = await settledRow(`${name}/`);
      const icon = linkIconBox(longRow);
      expect({ name, width: icon.width, height: icon.height }).toEqual({
        name,
        width: reference.width,
        height: reference.height,
      });
      expect(icon.right).toBe(reference.right);
      expect(nameBox(longRow).right).toBeLessThanOrEqual(icon.left);
    }
  });

  test('opening a page link opens it by the link path for the server to redirect, without listing it as a page', async () => {
    renderWithPersonalSettings(<SizedTree />);

    await userEvent.click(await settledRow('CLAUDE.md'));

    await vi.waitUntil(() => rig.openTarget.mock.calls.length > 0, ROW_TIMEOUT);
    expect(rig.openTarget.mock.calls[0]?.[0]).toMatchObject({
      kind: 'doc',
      documentPath: 'CLAUDE.md',
    });
    expect(rig.addPage).not.toHaveBeenCalled();
  });

  test.each([
    ['beside a page of the same name', 'guide.md'],
    ['with no page of the same name', 'plan'],
  ])(
    'clicking a link this version cannot open, %s, says so once and opens nothing',
    async (_case, linkPath) => {
      const notice = "This version of OpenKnowledge can't open this link.";
      renderWithPersonalSettings(
        <>
          <SizedTree />
          <BaseToaster />
        </>,
      );

      const shown = noticeCounter(notice);

      await userEvent.click(await settledRow(linkPath));
      await vi.waitUntil(() => shown() > 0, ROW_TIMEOUT);

      await userEvent.click(await settledRow('CLAUDE.md'));
      await vi.waitUntil(() => rig.openTarget.mock.calls.length > 0, ROW_TIMEOUT);
      const opened = openedTargets();
      expect(opened).toContain('CLAUDE.md');
      expect(opened.filter((path) => path !== 'CLAUDE.md')).toEqual([]);
      expect(shown()).toBe(1);
    },
  );

  test('clicking a link this version cannot open while the page of the same name is open says so and leaves that page alone', async () => {
    const notice = "This version of OpenKnowledge can't open this link.";
    renderWithPersonalSettings(
      <>
        <SizedTree />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await settledRow('guide.mdx'));
    await vi.waitUntil(
      () =>
        row('guide.mdx')?.getAttribute('aria-selected') === 'true' && openedTargets().length > 0,
      ROW_TIMEOUT,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    rig.openTarget.mockClear();
    const shown = noticeCounter(notice);

    await userEvent.click(await settledRow('guide.md'));
    await vi.waitUntil(() => shown() > 0, ROW_TIMEOUT);

    await userEvent.click(await settledRow('CLAUDE.md'));
    await vi.waitUntil(() => openedTargets().includes('CLAUDE.md'), ROW_TIMEOUT);
    expect(openedTargets().filter((path) => path !== 'CLAUDE.md')).toEqual([]);
    expect(shown()).toBe(1);
  });

  test('each attempt to open a link this version cannot open says so again', async () => {
    const notice = "This version of OpenKnowledge can't open this link.";
    renderWithPersonalSettings(
      <>
        <SizedTree />
        <BaseToaster />
      </>,
    );
    const shown = noticeCounter(notice);

    await userEvent.click(await settledRow('guide.md'));
    await vi.waitUntil(() => shown() > 0, ROW_TIMEOUT);
    await userEvent.click(await settledRow('guide.md'));
    await userEvent.click(await settledRow('plan'));

    await userEvent.click(await settledRow('CLAUDE.md'));
    await vi.waitUntil(() => openedTargets().includes('CLAUDE.md'), ROW_TIMEOUT);
    expect(shown()).toBe(3);
  });

  test('Cloud web offers Open in new tab on a link it can open, and not on a link this version cannot open', async () => {
    const { setBrowserBrainId, getCloudBrain, getControlPlane } = await import(
      '@/lib/brain-capabilities'
    );
    const original = window.location.href;
    window.history.replaceState(null, '', `/projects/${stamps.brainId}/`);
    setBrowserBrainId(stamps.brainId);
    throughBrainApi();
    onTestFinished(() => {
      window.history.replaceState(null, '', original);
      setBrowserBrainId(null);
    });
    expect(getControlPlane().kind).toBe('cloud');
    expect(getCloudBrain()).toBeNull();
    renderWithPersonalSettings(<SizedTree />);

    for (const path of ['CLAUDE.md', 'guide.md', 'plan']) {
      await userEvent.click(await settledRow(path), { button: 'right' });
      expect(await screen.findByRole('menuitem', { name: 'Copy link' })).toBeVisible();
      const open = screen.queryByRole('menuitem', { name: 'Open in new tab' });
      if (path === 'CLAUDE.md') expect(open).toBeVisible();
      else expect(open).toBeNull();
      await userEvent.keyboard('{Escape}');
      await vi.waitUntil(() => screen.queryByRole('menu') === null, ROW_TIMEOUT);
    }
  });

  test('a link row offers Delete but not Rename or Duplicate, which a page row offers', async () => {
    renderWithPersonalSettings(<SizedTree />);

    await userEvent.click(await settledRow('docs/'));
    await userEvent.click(await settledRow('docs/a.md'), { button: 'right' });
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await vi.waitUntil(() => screen.queryByRole('menu') === null, ROW_TIMEOUT);

    for (const link of ['CLAUDE.md', 'notes/']) {
      await userEvent.click(await settledRow(link), { button: 'right' });
      expect(await screen.findByRole('menuitem', { name: /delete/i })).toBeVisible();
      expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Duplicate' })).toBeNull();
      await userEvent.keyboard('{Escape}');
      await vi.waitUntil(() => screen.queryByRole('menu') === null, ROW_TIMEOUT);
    }
  });

  test('renaming or duplicating a link row from the keyboard explains the refusal and sends nothing', async () => {
    const refusal = 'A link can only be deleted. Move or copy what it points to instead.';
    renderWithPersonalSettings(
      <>
        <SizedTree />
        <BaseToaster />
      </>,
    );
    const sent = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => String(input instanceof Request ? input.url : input))
        .filter((url) => /\/(move|duplicate)\b/.test(url));

    await userEvent.click(await settledRow('CLAUDE.md'));
    await userEvent.keyboard('{F2}');
    expect(await screen.findByText(refusal)).toBeVisible();
    expect(row('CLAUDE.md')?.querySelector('input[data-item-rename-input]') ?? null).toBeNull();

    toast.clearAll();
    await vi.waitUntil(() => screen.queryByText(refusal) === null, ROW_TIMEOUT);
    const rowsBefore = document
      .querySelector(FILE_TREE_TAG_NAME)
      ?.shadowRoot?.querySelectorAll('[role="treeitem"]').length;
    await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
    expect(await screen.findByText(refusal)).toBeVisible();
    expect(
      document.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot?.querySelectorAll('[role="treeitem"]')
        .length,
    ).toBe(rowsBefore);
    expect(sent()).toEqual([]);
  });

  test('deleting a link names only the link; deleting an item through a folder link names the real item and path', async () => {
    renderWithPersonalSettings(<SizedTree />);

    await userEvent.click(await settledRow('notes/'));
    await userEvent.keyboard('{Delete}');
    const linkDialog = await screen.findByRole('alertdialog', { name: 'Delete link notes' });
    expect(
      within(linkDialog).getByText(
        exactTextContent(
          'Are you sure you want to delete the link notes? Only the link is deleted; what it points to stays.',
        ),
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await vi.waitUntil(() => screen.queryByRole('alertdialog') === null, ROW_TIMEOUT);

    await userEvent.click(await settledRow('notes/a.md'));
    await userEvent.keyboard('{Delete}');
    const throughLink = await screen.findByRole('alertdialog', { name: 'Delete a.md' });
    expect(
      within(throughLink).getByText(
        exactTextContent(
          'You reached this item through the link notes. Deleting it deletes the real item at docs/a.md, not the link.',
        ),
      ),
    ).toBeVisible();
  });

  test('confirming a link delete deletes the link by its ID, never the folder it points to', async () => {
    throughBrainApi();
    renderWithPersonalSettings(<SizedTree />);

    await userEvent.click(await settledRow('notes/'));
    await userEvent.keyboard('{Delete}');
    await confirmLinkDelete(await screen.findByRole('alertdialog', { name: 'Delete link notes' }));

    expect(deletesSent()).toEqual([
      expect.stringMatching(new RegExp(`/symlinks/${fixtureId('symlink', 'notes')}$`)),
    ]);
  });

  test('a link delete whose name a folder took while it was open says so and deletes nothing', async () => {
    const root = FOLDERS[''] ?? [];
    onTestFinished(() => {
      FOLDERS[''] = root;
      folderRevision = 1;
    });
    throughBrainApi();
    renderWithPersonalSettings(<SizedTree />);

    await userEvent.click(await settledRow('notes/'));
    await userEvent.keyboard('{Delete}');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete link notes' });
    FOLDERS[''] = [
      ...root.map((item) =>
        (item as { path?: string }).path === 'notes' ? folderItem('notes') : item,
      ),
      pageItem('fresh.md'),
    ];
    folderRevision = 2;
    act(() => emitDocumentsChanged(['files']));
    await settledRow('fresh.md');

    expect(
      await within(dialog).findByText(
        'This item was renamed or moved in the meantime. Close this and try again from its new name.',
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(deletesSent()).toEqual([]);
  });
});
