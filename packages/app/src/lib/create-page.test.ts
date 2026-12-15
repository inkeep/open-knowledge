import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { toast } from '@/lib/toast';
import { getBrainScopeGeneration } from './brain-scope';
import {
  createPageErrorMessage,
  createPageFromSeedAndUpdate,
  createPagePathFromSeed,
  nextUntitledDocName,
  openCreatedPage,
} from './create-page';
import { forgetAwaitedListedAddress } from './followed-rename-address';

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

describe('nextUntitledDocName', () => {
  it('starts at bare "untitled" at the content root', () => {
    expect(nextUntitledDocName('', new Set())).toBe('untitled');
  });

  it('prefixes the directory', () => {
    expect(nextUntitledDocName('notes/daily', new Set())).toBe('notes/daily/untitled');
  });

  it('skips taken names, numbering from 2', () => {
    expect(nextUntitledDocName('', new Set(['untitled']))).toBe('untitled-2');
    expect(nextUntitledDocName('', new Set(['untitled', 'untitled-2']))).toBe('untitled-3');
  });

  it('fills the first gap rather than appending past the highest', () => {
    expect(nextUntitledDocName('', new Set(['untitled', 'untitled-3']))).toBe('untitled-2');
  });

  it('scopes taken-ness to the directory', () => {
    expect(nextUntitledDocName('notes', new Set(['untitled']))).toBe('notes/untitled');
  });

  it('counts a name that differs only by letter case as taken, as the server does', () => {
    expect(nextUntitledDocName('', new Set(['Untitled']))).toBe('untitled-2');
    expect(nextUntitledDocName('Notes', new Set(['notes/UNTITLED']))).toBe('Notes/untitled-2');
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

  function harness(docName: string, requestedPath: string): string {
    const stub = {
      location: { hash: '' },
      dispatchEvent: () => true,
    };
    (globalThis as { window?: unknown }).window = stub;
    openCreatedPage(
      docName,
      storedDocumentPath(requestedPath),
      () => {},
      getBrainScopeGeneration(),
    );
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
      'server/Chosen Name',
      storedDocumentPath('server/Chosen Name.mdx'),
      (docName, _docExt, path) => {
        effects.push(['add', docName, path, location.hash]);
      },
      getBrainScopeGeneration(),
    );
    expect(effects).toEqual([
      ['add', 'server/Chosen Name', 'server/Chosen Name.mdx', '#/server/Chosen%20Name.mdx'],
      ['openknowledge:documents-changed', { channels: ['files', 'backlinks', 'graph'] }],
    ]);
  });

  it('opens the created page at the file path its create named', () => {
    expect(harness('My Notes', 'My Notes.md')).toBe('#/My%20Notes.md');
    expect(harness('notes/draft', 'notes/draft.mdx')).toBe('#/notes/draft.mdx');
    expect(harness('board.excalidraw', 'board.excalidraw')).toBe('#/board.excalidraw');
  });

  it('encodes a name containing a route metacharacter so the new page opens', () => {
    expect(harness('# 2 - Tokens', '# 2 - Tokens.md')).toBe('#/%23%202%20-%20Tokens.md');
    expect(harness('What now?', 'What now?.md')).toBe('#/What%20now%3F.md');
  });

  it('keeps the slash a route separator for a nested name', () => {
    expect(harness('My Notes/# 2 - Tokens', 'My Notes/# 2 - Tokens.md')).toBe(
      '#/My%20Notes/%23%202%20-%20Tokens.md',
    );
  });

  it('leaves the address alone and still adds the page when the server chose a name the path does not give', () => {
    const added: unknown[] = [];
    const location = { hash: '#/original.md' };
    (globalThis as { window?: unknown }).window = {
      location,
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    openCreatedPage(
      'server/Chosen Name',
      storedDocumentPath('asked/for.md'),
      (docName, _docExt, path) => added.push([docName, path]),
      getBrainScopeGeneration(),
    );
    expect(location.hash).toBe('#/original.md');
    expect(added).toEqual([['server/Chosen Name', undefined]]);
  });

  it.each([
    ['Plan', 'Plan.MDX'],
    ['notes/Plan', 'notes/Plan.Md'],
  ])(
    'leaves the address alone for %s when the request spells the page suffix in a case the server does not store',
    (docName, requestedPath) => {
      const added: unknown[] = [];
      const location = { hash: '#/original.md' };
      (globalThis as { window?: unknown }).window = {
        location,
        dispatchEvent: () => true,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      openCreatedPage(
        docName,
        storedDocumentPath(requestedPath),
        (name, _docExt, path) => added.push([name, path]),
        getBrainScopeGeneration(),
      );
      expect(location.hash).toBe('#/original.md');
      expect(added).toEqual([[docName, undefined]]);
    },
  );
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
      vi.fn(async () => Response.json({ docName: 'server/name' })),
    );
    const result = await createPageFromSeedAndUpdate(
      { initialDir: '/notes/', suggestedName: 'new' },
      {
        addPage: (name) => calls.push(['add', name]),
        onCreated: (name, requestedPath) => calls.push(['created', name, requestedPath]),
      },
    );
    expect(result).toEqual({ docName: 'server/name', requestedPath: 'notes/new.md' });
    expect(calls).toEqual([
      ['add', 'server/name'],
      { channels: ['files', 'backlinks', 'graph'] },
      ['created', 'server/name', 'notes/new.md'],
    ]);
    expect(location.hash).toBe('#/original');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/create-page', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.any(String),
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
              : { type: 'urn:openknowledge:error:doc-already-exists', title: 'Already exists' },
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
