import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

const addPage = vi.fn();
vi.doMock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ addPage }),
}));
vi.doMock('@/lib/runtime-profile', () => ({ useHasProjectRuntime: () => false }));

const { NewItemDialog } = await import('./NewItemDialog');
const { __resetPageListCacheForTests } = await import('@/editor/page-list-cache');

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  addPage.mockClear();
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
      window.location.hash = '#/original';
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body, { status })),
      );
      render(
        <NewItemDialog
          open
          onOpenChange={onOpenChange}
          kind="file"
          initialDir="notes"
          suggestedName="new"
          onCreated={onCreated}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      expect((await screen.findByRole('alert')).textContent).toBe(message);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(addPage).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/original');
      window.removeEventListener('openknowledge:documents-changed', changed);
    },
  );

  it('closes and opens the server document after valid creation', async () => {
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    window.history.replaceState(null, '', '#/original.md');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ documentPath: 'server/Chosen Name.mdx' })),
    );
    render(
      <NewItemDialog
        open
        onOpenChange={onOpenChange}
        kind="file"
        initialDir="notes"
        suggestedName="new"
        onCreated={onCreated}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('server/Chosen Name.mdx'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(addPage).toHaveBeenCalledWith('server/Chosen Name.mdx');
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ documentPath: path })),
    );
    render(
      <NewItemDialog
        open
        onOpenChange={vi.fn()}
        kind="file"
        initialDir="notes"
        suggestedName="new"
        onCreated={onCreated}
      />,
    );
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

expectPageListDoublesToConform('usePageList');
