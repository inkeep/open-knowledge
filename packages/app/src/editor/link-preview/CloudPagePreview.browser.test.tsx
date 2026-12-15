import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CloudPagePreview } from './CloudPagePreview';

afterEach(() => {
  cleanup();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  vi.unstubAllGlobals();
});

function serveDocuments(documents: Readonly<Record<string, string>>): string[] {
  const origin = pageCloudServer();
  installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
  bindPageAccount('reader');
  const beneath = globalThis.fetch;
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    if (!url.pathname.startsWith('/v1/')) return beneath(input, init);
    const path = url.searchParams.get('path') ?? '';
    reads.push(path);
    const content = documents[path];
    return content === undefined
      ? Response.json(
          { defined: true, code: 'NOT_FOUND', message: 'Document not found' },
          { status: 404 },
        )
      : Response.json({
          document: {
            ...documentMetadata(path),
            id: generateResourceId('document'),
            title: 'Draft plan',
          },
          content,
          etag: '"sha256-1"',
        });
  });
  return reads;
}

function preview(path: string) {
  return (
    <TooltipProvider delay={0}>
      <CloudPagePreview href={`${pageCloudServer()}${path}`} />
    </TooltipProvider>
  );
}

test('a link to an mdx page reads that file once, by its exact path, and titles the card from the answer', async () => {
  const reads = serveDocuments({ 'notes/draft.mdx': '# Draft plan\n\nShip the beta first.' });
  renderWithI18n(preview('/studio/plans/~/notes/draft.mdx'));
  await expect.element(page.getByText('Draft plan', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Ship the beta first.')).toBeVisible();
  expect(reads).toEqual(['notes/draft.mdx']);
});

test('a link naming a page without its extension reads only that literal path and shows no card', async () => {
  const reads = serveDocuments({ 'notes/draft.mdx': '# Draft plan\n\nShip the beta first.' });
  renderWithI18n(preview('/studio/plans/~/notes/draft'));
  await expect.poll(() => reads).toEqual(['notes/draft']);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(page.getByText('Draft plan', { exact: true }).elements()).toHaveLength(0);
  expect(reads).toEqual(['notes/draft']);
});

test('a link to a Studio skill page shows its SKILL.md card', async () => {
  const reads = serveDocuments({
    '.claude/skills/triage/SKILL.md': '# Draft plan\n\nSort new bugs by severity.',
  });
  renderWithI18n(preview('/studio/plans/~/skills/.claude/skills/triage/SKILL'));
  await expect.element(page.getByText('Draft plan', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Sort new bugs by severity.')).toBeVisible();
  expect(reads.toSorted()).toEqual([
    '.claude/skills/triage/SKILL.md',
    '.claude/skills/triage/SKILL.mdx',
  ]);
});

test('a Studio address naming a page stored as mdx shows its card', async () => {
  serveDocuments({
    '.claude/skills/triage/references/checklist.mdx': '# Draft plan\n\nCheck the logs first.',
  });
  renderWithI18n(preview('/studio/plans/~/skills/.claude/skills/triage/references/checklist'));
  await expect.element(page.getByText('Draft plan', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Check the logs first.')).toBeVisible();
});
