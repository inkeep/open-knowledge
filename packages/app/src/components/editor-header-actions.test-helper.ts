import { isBrainBootstrapPath } from '@inkeep/openknowledge-core/public-api';
import { DocumentListEntrySchema } from '@inkeep/openknowledge-core/schemas/api';
import { expect, onTestFinished, vi } from 'vitest';
import { type Locator, locators, page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { ACME, HANDBOOK_ID, handbook } from '@/cloud-web/settings-search.test-helper';
import { BRAIN_SERVER_FACTS } from '@/test-utils/brain-server-reads.test-helper';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

declare module 'vitest/browser' {
  interface LocatorSelectors {
    getByCss(selector: string): Locator;
  }
}

locators.extend({
  getByCss(selector) {
    return `css=${selector}`;
  },
});

export const breadcrumb = page.getByRole('navigation', { name: 'breadcrumb' });
export const pageName = breadcrumb.getByCss('[aria-current="page"]');
export const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
export const exportPage = page.getByRole('button', { name: 'Copy page', exact: true });
export const markdownMode = page.getByRole('button', { name: 'Markdown editor', exact: true });
export const panelToggle = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
export const editorHeader = page.getByRole('main').getByCss('header').filter({ has: breadcrumb });

export const box = (locator: Locator) => locator.element().getBoundingClientRect();

export async function openShareableCloudPage({
  withNeighbor = false,
  importedSkill = false,
  additionalPages = [],
  brain = handbook('owner'),
}: {
  withNeighbor?: boolean;
  importedSkill?: boolean;
  additionalPages?: readonly string[];
  brain?: ReturnType<typeof handbook>;
} = {}) {
  const docPath = 'launch-plan.md';
  const path = `/acme/handbook/~/${docPath}`;
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal(
    'WebSocket',
    brainDocumentSocket((name) =>
      name === 'neighbor.md' ? 'A different page.' : 'A page to share.',
    ),
  );
  onTestFinished(cleanupCloudWeb);
  await page.viewport(1600, 900);
  const skill = {
    name: 'review',
    description: null,
    path: '.claude/skills/review/SKILL.md',
    hosts: ['claude'],
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: false,
    origin: importedSkill
      ? {
          source: './vendor/field-kit',
          publisher: null,
          skill: null,
          marketplaceUrl: null,
          importedAt: '2026-11-01T00:00:00Z',
        }
      : null,
    modified: importedSkill,
    revertable: importedSkill,
    plugin: null,
  };
  const documents = [
    {
      kind: 'document',
      documentPath: docPath,
      docExt: '.md',
      path: docPath,
      title: 'launch-plan',
      size: 16,
      modified: '2026-12-01T00:00:00Z',
    },
    ...additionalPages.map((name) => ({
      kind: 'document' as const,
      documentPath: `${name}.md`,
      docExt: '.md',
      path: `${name}.md`,
      title: name,
      size: 16,
      modified: null,
    })),
    ...(withNeighbor
      ? ([
          {
            kind: 'document',
            documentPath: 'neighbor.md',
            docExt: '.md',
            path: 'neighbor.md',
            title: 'Neighbor',
            size: 10,
            modified: null,
          },
          {
            kind: 'document',
            documentPath: '.claude/skills/review/SKILL.md',
            docExt: '.md',
            path: '.claude/skills/review/SKILL.md',
            title: 'SKILL',
            size: 10,
            modified: null,
          },
        ] as const)
      : []),
  ] as const;
  const listed = documents.map((doc) =>
    DocumentListEntrySchema.parse({ ...doc, modified: doc.modified ?? undefined }),
  );
  const { fake } = renderCloudWebAt(
    path,
    { workspaces: [ACME], brains: [brain] },
    (url, init) => {
      const tree = parseNamespaceRequest(url.href, init);
      if (tree !== undefined && tree.query.get('recursive') !== 'true')
        return Promise.resolve(namespaceListingResponse(tree, listed));
      if (isBrainBootstrapPath(url.pathname))
        return Promise.resolve(
          Response.json({
            projectId: HANDBOOK_ID,
            projectName: 'Handbook',
            runtimeProfile: 'store-backed',
            collabUrl: 'ws://localhost/collab',
          }),
        );
      if (importedSkill && url.pathname.endsWith('/skills/review/upstream'))
        return Promise.resolve(
          Response.json({
            updateAvailable: true,
            source: './vendor/field-kit',
            localBody: null,
            upstreamBody: null,
          }),
        );
      if (url.pathname.endsWith('/skills/installed'))
        return Promise.resolve(Response.json({ skills: [], packs: [] }));
      if (url.pathname.endsWith('/notices')) return Promise.resolve(Response.json({ notices: [] }));
      return undefined;
    },
    (fake) => {
      if (withNeighbor)
        fake.replaceEveryAnswer('brains.server.get', {
          ...BRAIN_SERVER_FACTS,
          serves: { ...BRAIN_SERVER_FACTS.serves, agentThreads: true },
        });
      fake.replaceEveryAnswer(
        'brains.files.list',
        filePage(
          documents.map((doc) =>
            documentItem(doc.path, {
              title: doc.title,
              size: doc.size,
              ...(doc.modified === null ? {} : { updatedAt: doc.modified }),
            }),
          ),
        ),
      );
      fake.replaceEveryAnswer('brains.skills.list', {
        items: withNeighbor ? [skill] : [],
        nextCursor: null,
        etag: null,
        hostAliases: {},
      });
    },
  );
  await page.getByRole('treeitem', { name: 'launch-plan.md', exact: true }).dblClick();
  const group = page.getByRole('group', { name: 'pane 1 launch-plan' });
  const share = group.getByRole('button', {
    name: brain.audience === 'restricted' ? /^Share(?:\.|$)/ : 'Share. Everyone in Acme',
    exact: true,
  });
  await expect.element(share).toBeVisible();
  return { fake, group, share };
}

export async function splitShareablePane() {
  await openShareableCloudPage({ withNeighbor: true });
  await page.viewport(2200, 900);
  await page.getByRole('treeitem', { name: 'neighbor.md', exact: true }).dblClick();
  await page
    .getByRole('button', { name: 'launch-plan.md', exact: true })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const group = page.getByRole('group', { name: 'pane 2 launch-plan' });
  await expect.element(group.getByRole('button', { name: /^Share/ })).toBeVisible();
  const row = group.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  if (!row) throw new Error('Missing second pane');
  const allocate = async (width: number) => {
    const pane = row.parentElement;
    if (!pane) throw new Error('The row needs a pane');
    pane.style.minInlineSize = `${width}px`;
    pane.style.maxInlineSize = `${width}px`;
    await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(width);
  };
  return { group, row, allocate };
}

export async function expectWholeTab(row: HTMLElement) {
  const scroller = row.querySelector('[data-editor-tab-scroll]');
  if (!scroller) throw new Error('Missing tab scroller');
  const tabs = [...scroller.querySelectorAll<HTMLElement>('[data-editor-tab-sortable]')];
  const read = () => {
    const viewport = scroller.getBoundingClientRect();
    return tabs.map((tab) => {
      const box = tab.getBoundingClientRect();
      return {
        width: box.width,
        min: parseFloat(getComputedStyle(tab).minInlineSize),
        start: box.left - viewport.left,
        end: viewport.right - box.right,
      };
    });
  };
  await expect
    .poll(
      () => read().some((tab) => tab.width >= tab.min && tab.start >= -0.5 && tab.end >= -0.5),
      { message: JSON.stringify({ row: row.getBoundingClientRect().width, tabs: read() }) },
    )
    .toBe(true);
}

export async function openStudioSkill() {
  await page.getByRole('button', { name: 'Skills Studio', exact: true }).click();
  await page
    .getByRole('navigation', { name: 'File sidebar' })
    .getByCss('[data-item-path="Brain/review/"]')
    .dblClick();
}
