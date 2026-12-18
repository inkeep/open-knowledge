import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { NewItemDialog } from './NewItemDialog';
import { PageListProvider, usePageList } from './PageListContext';

vi.mock(import('@/lib/brain-api-fetch'), async (importOriginal) => ({
  ...(await importOriginal()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries: vi.fn<typeof import('@/lib/brain-listing').listBrainEntries>(),
}));
vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries,
}));

const EXISTING = 'notes/existing.md';

function ListedPages() {
  const { loading, pages } = usePageList();
  return loading ? null : <output data-testid="listed-pages">{[...pages].join(', ')}</output>;
}

function answerBrainFiles(createPage: () => Response): void {
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === 'brain:createPage' && init?.method === 'POST'
        ? createPage()
        : beneath(input, init),
    ),
  );
}

async function mountDialog(props: ComponentProps<typeof NewItemDialog>) {
  renderWithI18n(
    <PageListProvider>
      <ListedPages />
      <NewItemDialog {...props} />
    </PageListProvider>,
  );
  await expect.element(page.getByTestId('listed-pages')).toHaveTextContent(EXISTING);
}

beforeEach(() => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: EXISTING,
        title: 'Existing',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
    ]),
  );
  const originalLocation = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', originalLocation));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  listBrainEntries.mockReset();
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
});

describe('NewItemDialog creation', () => {
  it.each([
    {
      status: 409,
      body: { type: 'urn:openknowledge:error:document-already-exists', title: 'Already exists' },
      message: 'Already exists',
    },
  ])(
    'keeps the dialog open without success effects for $status / $message',
    async ({ status, body, message }) => {
      const onOpenChange = vi.fn();
      const onCreated = vi.fn();
      const changed = vi.fn();
      window.addEventListener('openknowledge:documents-changed', changed);
      onTestFinished(() => window.removeEventListener('openknowledge:documents-changed', changed));
      window.history.replaceState(null, '', '#/original');
      answerBrainFiles(() => Response.json(body, { status }));
      await mountDialog({
        open: true,
        onOpenChange,
        kind: 'file',
        initialDir: 'notes',
        suggestedName: 'new',
        onCreated,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      expect((await screen.findByRole('alert')).textContent).toBe(message);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(screen.getByTestId('listed-pages').textContent).toBe(EXISTING);
      expect(changed).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/original');
    },
  );

  it('closes and opens the server document after valid creation', async () => {
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    window.history.replaceState(null, '', '#/original.md');
    answerBrainFiles(() => Response.json({ documentPath: 'server/Chosen Name.mdx' }));
    await mountDialog({
      open: true,
      onOpenChange,
      kind: 'file',
      initialDir: 'notes',
      suggestedName: 'new',
      onCreated,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('server/Chosen Name.mdx'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByTestId('listed-pages').textContent).toBe(
      `${EXISTING}, server/Chosen Name.mdx`,
    );
    expect(window.location.hash).toBe('#/server/Chosen%20Name.mdx');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('brain:createPage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.any(String),
      signal: undefined,
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'notes/new.md',
      idempotencyKey: expect.any(String),
    });
  });

  it.each([
    { typed: 'test.py', path: 'notes/test.py' },
    { typed: 'src/a.ts', path: 'notes/src/a.ts' },
    { typed: 'flow.mmd', path: 'notes/flow.mmd' },
    { typed: 'guide.mdx', path: 'notes/guide.mdx' },
    { typed: 'plan.md', path: 'notes/plan.md' },
    { typed: 'plan', path: 'notes/plan.md' },
    { typed: 'Release v1.2', path: 'notes/Release v1.2.md' },
    { typed: 'v2.final', path: 'notes/v2.final.md' },
  ])('sends $typed as $path', async ({ typed, path }) => {
    const onCreated = vi.fn();
    answerBrainFiles(() => Response.json({ documentPath: path }));
    await mountDialog({
      open: true,
      onOpenChange: vi.fn(),
      kind: 'file',
      initialDir: 'notes',
      suggestedName: 'new',
      onCreated,
    });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: typed } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(path));
    expect(fetch).toHaveBeenCalledExactlyOnceWith('brain:createPage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.any(String),
      signal: undefined,
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      path: path,
      idempotencyKey: expect.any(String),
    });
  });
});
