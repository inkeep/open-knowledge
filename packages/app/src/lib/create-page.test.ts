import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { toast } from '@/lib/toast';
import { getBrainScopeGeneration } from './brain-scope';
import {
  createPageErrorMessage,
  createPageFromSeedAndUpdate,
  createPagePathFromSeed,
  nextFreePagePath,
  nextUntitledPagePath,
  openCreatedPage,
} from './create-page';
import { forgetAwaitedListedAddress } from './followed-rename-address';

vi.mock('./brain-api-fetch', async () => ({
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

beforeEach(installWebStorageInNode);

const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';

describe('createPagePathFromSeed', () => {
  test('creates a root markdown path from a suggested name', () => {
    expect(createPagePathFromSeed({ initialDir: '', suggestedName: 'new-note.md' })).toBe(
      'new-note.md',
    );
  });

  test('preserves nested initial directory', () => {
    expect(createPagePathFromSeed({ initialDir: 'docs/guides', suggestedName: 'intro.md' })).toBe(
      'docs/guides/intro.md',
    );
  });

  test('normalizes leading and trailing directory slashes', () => {
    expect(createPagePathFromSeed({ initialDir: '/docs/', suggestedName: 'intro' })).toBe(
      'docs/intro.md',
    );
  });

  test('preserves supported typed extension', () => {
    expect(createPagePathFromSeed({ initialDir: 'docs', suggestedName: 'intro.mdx' })).toBe(
      'docs/intro.mdx',
    );
  });

  test.each([
    ['Release v1.2', 'docs/Release v1.2.md'],
    ['v2.final', 'docs/v2.final.md'],
    ['Dr. Smith', 'docs/Dr. Smith.md'],
    ['2026.10.22 standup', 'docs/2026.10.22 standup.md'],
    ['Makefile', 'docs/Makefile.md'],
  ])(
    'a link target %s without a known text extension becomes a Markdown page',
    (suggestedName, path) => {
      expect(createPagePathFromSeed({ initialDir: 'docs', suggestedName })).toBe(path);
    },
  );

  test.each([
    ['test.py', 'docs/test.py'],
    ['flow.mmd', 'docs/flow.mmd'],
    [' src/app.ts ', 'docs/src/app.ts'],
  ])('a link target %s with a known text extension keeps its name', (suggestedName, path) => {
    expect(createPagePathFromSeed({ initialDir: 'docs', suggestedName })).toBe(path);
  });
});

describe('nextUntitledPagePath', () => {
  it('starts at untitled.md at the content root', () => {
    expect(nextUntitledPagePath('', new Set())).toBe('untitled.md');
  });

  it('prefixes the directory', () => {
    expect(nextUntitledPagePath('notes/daily', new Set())).toBe('notes/daily/untitled.md');
  });

  it('skips taken paths, numbering from 2', () => {
    expect(nextUntitledPagePath('', new Set(['untitled.md']))).toBe('untitled-2.md');
    expect(nextUntitledPagePath('', new Set(['untitled.md', 'untitled-2.md']))).toBe(
      'untitled-3.md',
    );
  });

  it('fills the first gap rather than appending past the highest', () => {
    expect(nextUntitledPagePath('', new Set(['untitled.md', 'untitled-3.md']))).toBe(
      'untitled-2.md',
    );
  });

  it('scopes taken-ness to the directory', () => {
    expect(nextUntitledPagePath('notes', new Set(['untitled.md']))).toBe('notes/untitled.md');
  });

  it('counts a page that differs only by letter case as taken, as the server does', () => {
    expect(nextUntitledPagePath('', new Set(['Untitled.md']))).toBe('untitled-2.md');
    expect(nextUntitledPagePath('Notes', new Set(['notes/UNTITLED.md']))).toBe(
      'Notes/untitled-2.md',
    );
  });

  it('counts a page with the other page extension as taken, since the server refuses the pair', () => {
    expect(nextUntitledPagePath('', new Set(['untitled.mdx']))).toBe('untitled-2.md');
  });
});

describe('nextFreePagePath', () => {
  it('uses the name a person typed', () => {
    expect(nextFreePagePath('', new Set(), 'Meeting notes.md')).toBe('Meeting notes.md');
  });

  it('numbers a taken name from 2, keeping its page extension', () => {
    expect(nextFreePagePath('', new Set(['plan.mdx']), 'plan.mdx')).toBe('plan-2.mdx');
    expect(nextFreePagePath('', new Set(['plan.md', 'plan-2.md']), 'plan.md')).toBe('plan-3.md');
  });
});

describe('openCreatedPage', () => {
  const realWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    forgetAwaitedListedAddress();
    toast.clearAll();
    if (realWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = realWindow;
  });

  function harness(path: string): string {
    const stub = {
      location: { hash: '' },
      dispatchEvent: () => true,
    };
    (globalThis as { window?: unknown }).window = stub;
    openCreatedPage(storedDocumentPath(path), () => {}, getBrainScopeGeneration());
    return stub.location.hash;
  }

  it('navigates, adds the page, then publishes one change event', () => {
    const effects: unknown[] = [];
    const location = { hash: '#/original' };
    (globalThis as { window?: unknown }).window = {
      location,
      dispatchEvent: (event: CustomEvent) => {
        effects.push([event.type, event.detail]);
        return true;
      },
    };
    openCreatedPage(
      storedDocumentPath('server/Chosen Name.mdx'),
      (path) => {
        effects.push(['add', path, location.hash]);
      },
      getBrainScopeGeneration(),
    );
    expect(effects).toEqual([
      ['add', 'server/Chosen Name.mdx', '#/server/Chosen%20Name.mdx'],
      ['openknowledge:documents-changed', { channels: ['files', 'backlinks', 'graph'] }],
    ]);
  });

  it('opens the created page at its path', () => {
    expect(harness('My Notes.md')).toBe('#/My%20Notes.md');
    expect(harness('notes/draft.mdx')).toBe('#/notes/draft.mdx');
    expect(harness('board.excalidraw')).toBe('#/board.excalidraw');
  });

  it('encodes a name containing a route metacharacter so the new page opens', () => {
    expect(harness('# 2 - Tokens.md')).toBe('#/%23%202%20-%20Tokens.md');
    expect(harness('What now?.md')).toBe('#/What%20now%3F.md');
  });

  it('keeps the slash a route separator for a nested name', () => {
    expect(harness('My Notes/# 2 - Tokens.md')).toBe('#/My%20Notes/%23%202%20-%20Tokens.md');
  });
});

describe('createPageFromSeedAndUpdate', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('adds the server name, emits changes, then calls the UI callback without navigating itself', async () => {
    const calls: unknown[] = [];
    const location = { hash: '#/original' };
    vi.stubGlobal('window', {
      location,
      dispatchEvent: (event: CustomEvent) => {
        calls.push(event.detail);
        return true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ documentPath: 'server/name.md' })),
    );
    const result = await createPageFromSeedAndUpdate(
      { initialDir: '/notes/', suggestedName: 'new' },
      {
        addPage: (path) => calls.push(['add', path]),
        onCreated: (path) => calls.push(['created', path]),
      },
    );
    expect(result).toEqual({ path: 'server/name.md' });
    expect(calls).toEqual([
      ['add', 'server/name.md'],
      { channels: ['files', 'backlinks', 'graph'] },
      ['created', 'server/name.md'],
    ]);
    expect(location.hash).toBe('#/original');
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

  it.each([200, 409])(
    'does not publish success effects for an unusable response with status %i',
    async (status) => {
      const addPage = vi.fn();
      const onCreated = vi.fn();
      const dispatchEvent = vi.fn();
      vi.stubGlobal('window', { dispatchEvent });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json(
            status === 200
              ? {}
              : {
                  type: 'urn:openknowledge:error:document-already-exists',
                  title: 'Already exists',
                },
            { status },
          ),
        ),
      );
      await expect(
        createPageFromSeedAndUpdate(
          { initialDir: '', suggestedName: 'missing' },
          { addPage, onCreated },
        ),
      ).rejects.toThrow(status === 200 ? PAGE_MAY_EXIST : 'Already exists');
      expect(addPage).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(dispatchEvent).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('formats boundary errors in the UI adapter', () => {
    expect(createPageErrorMessage({ kind: 'http', status: 503 })).toBe('Server error (HTTP 503)');
    expect(createPageErrorMessage({ kind: 'unconfirmed' })).toBe(PAGE_MAY_EXIST);
    expect(createPageErrorMessage({ kind: 'network' })).toBe('Network error — please try again');
  });
});
