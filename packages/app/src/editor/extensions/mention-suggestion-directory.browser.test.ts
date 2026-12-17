import { LinkFidelity, UserMention } from '@inkeep/openknowledge-core';
import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingRefused } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  __resetMentionDirectoryForTests,
  currentMentionScope,
  loadMentionPages,
  loadMentionPeople,
  MENTION_PEOPLE_REVALIDATE_MS,
} from '../mentions/mention-discovery';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import { setEditorSourceMode } from './editor-mode-context';
import { MentionSuggestionExtension, mentionSuggestionKey } from './mention-suggestion';

const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

function filePage(path: string, title: string) {
  return {
    kind: 'document',
    documentPath: path,
    path,
    title,
    docExt: '.md',
    size: 10,
    modified: '2026-09-18',
  };
}

function listedFiles(...pages: ReturnType<typeof filePage>[]): BrainListing {
  return listingOf(pages);
}

let editor: Editor | undefined;
let mounts = 0;
const userId = 'usr_7km2xp9qa4ls';
const json = { 'content-type': 'application/json' };

function isPeople(input: unknown): boolean {
  return String(input).endsWith('/comments/mention-candidates');
}

afterEach(() => {
  editor?.destroy();
  editor = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  cleanup();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  __resetMentionDirectoryForTests();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

function revalidationWindowElapsed(): void {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
}

function mount(
  fetchImplementation?: (input: string) => Promise<Response>,
  options: { cloud?: boolean } = {},
) {
  if (options.cloud !== false) {
    mounts += 1;
    setBrowserBrainId(`0a0b0c0d-0000-4000-8000-${String(mounts).padStart(12, '0')}`);
    setCommentsAvailable(true);
  }
  listBrainEntries.mockResolvedValue(listedFiles(filePage('plans/alex.md', 'Alex plan')));
  vi.stubGlobal(
    'fetch',
    vi.fn(
      fetchImplementation ??
        (async (input: string) => {
          const body = isPeople(input)
            ? {
                people: [],
                peopleComplete: false,
                candidates: [
                  {
                    userId,
                    displayName: 'Alex',
                    email: 'alex@example.com',
                    mentionToken: commentMentionToken(userId),
                  },
                ],
              }
            : {};
          return new Response(JSON.stringify(body), { status: 200, headers: json });
        }),
    ),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({
    element: host,
    extensions: [
      StarterKit.configure({ link: false }),
      UserMention,
      LinkFidelity,
      MentionSuggestionExtension,
    ],
  });
  renderWithI18n(createElement(EditorContent, { editor }));
  return editor;
}

test('local projects show file mentions without requesting Cloud people', async () => {
  const current = mount(undefined, { cloud: false });
  current.commands.insertContent('@Al');
  await screen.findByRole('option', { name: /Alex plan.*Files/ });
  expect(mentionSuggestionKey.getState(current.state)?.active).toBe(true);
  expect(vi.mocked(fetch).mock.calls.some(([input]) => isPeople(input))).toBe(false);
});

test('rich-text @ lets a user select a person with stable identity', async () => {
  const current = mount();
  current.commands.insertContent('@Al');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mention-kind="person"]')).not.toBeNull(),
  );
  fireEvent.click(screen.getByRole('option', { name: /Alex.*People/ }));
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    type: 'userMention',
    attrs: { userId },
  });
  expect(document.querySelector('[data-suggestion-popup="document-mention"]')).toBeNull();
});

test('rich-text file selections insert a normal Markdown link', async () => {
  const current = mount();
  current.commands.insertContent('@Al');
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mention-kind="file"]')).not.toBeNull(),
  );
  fireEvent.click(screen.getByRole('option', { name: /Alex plan.*Files/ }));
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    type: 'text',
    text: 'Alex plan',
    marks: [{ type: 'link', attrs: { href: './plans/alex.md' } }],
  });
});

test('loads the Cloud directory only when opened and filters later keystrokes locally', async () => {
  const current = mount();
  const fetchMock = vi.mocked(fetch);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(listBrainEntries).not.toHaveBeenCalled();

  current.commands.insertContent('@A');
  await screen.findByRole('option', { name: /Alex.*People/ });
  current.commands.insertContent('l');
  await screen.findByRole('option', { name: /Alex plan.*Files/ });

  expect(listBrainEntries).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls.filter(([input]) => isPeople(input))).toHaveLength(1);
});

test('refreshes a reopened picker with a newly added person', async () => {
  let peopleRequest = 0;
  const current = mount(async (input: string) => {
    if (isPeople(input)) {
      peopleRequest += 1;
      return new Response(
        JSON.stringify({
          people: [],
          peopleComplete: false,
          candidates:
            peopleRequest === 1
              ? [
                  {
                    userId,
                    displayName: 'Alex',
                    email: 'alex@example.com',
                    mentionToken: commentMentionToken(userId),
                  },
                ]
              : [
                  {
                    userId,
                    displayName: 'Alex',
                    email: 'alex@example.com',
                    mentionToken: commentMentionToken(userId),
                  },
                  {
                    userId: 'usr_9pt4mr8xv2nc',
                    displayName: 'Jordan',
                    email: 'jordan@example.com',
                    mentionToken: commentMentionToken('usr_9pt4mr8xv2nc'),
                  },
                ],
        }),
        { status: 200, headers: json },
      );
    }
    return new Response(JSON.stringify({}), { status: 200, headers: json });
  });
  listBrainEntries.mockResolvedValue(listedFiles());
  current.commands.insertContent('@Al');
  await screen.findByRole('option', { name: /Alex.*People/ });
  fireEvent.keyDown(current.view.dom, { key: 'Escape' });
  current.commands.clearContent();

  current.commands.insertContent('@Al');
  await screen.findByRole('option', { name: /Alex.*People/ });
  fireEvent.keyDown(current.view.dom, { key: 'Escape' });
  current.commands.clearContent();
  expect(peopleRequest).toBe(1);

  revalidationWindowElapsed();
  current.commands.insertContent('@Jo');
  await screen.findByRole('option', { name: /Jordan.*People/ });
  current.commands.insertContent('r');
  await screen.findByRole('option', { name: /Jordan.*People/ });

  expect(peopleRequest).toBe(2);
});

test('refreshes a reopened picker with a newly added file', async () => {
  let pagesRequest = 0;
  const current = mount(async (input: string) => {
    return new Response(
      JSON.stringify(isPeople(input) ? { candidates: [], people: [], peopleComplete: false } : {}),
      {
        status: 200,
        headers: json,
      },
    );
  });
  listBrainEntries.mockImplementation(async () => {
    pagesRequest += 1;
    return pagesRequest === 1
      ? listedFiles()
      : listedFiles(filePage('notes/new-file.md', 'New file'));
  });
  current.commands.insertContent('@');
  await screen.findByText('No matches');
  fireEvent.keyDown(current.view.dom, { key: 'Escape' });
  current.commands.clearContent();

  current.commands.insertContent('@Ne');
  await screen.findByRole('option', { name: /New file.*Files/ });
  current.commands.insertContent('w');
  await screen.findByRole('option', { name: /New file.*Files/ });

  expect(pagesRequest).toBe(2);
});

test('retries a failed directory load when the picker next opens', async () => {
  let pagesRequest = 0;
  const current = mount(async (input: string) => {
    return new Response(
      JSON.stringify(isPeople(input) ? { candidates: [], people: [], peopleComplete: false } : {}),
      {
        status: 200,
        headers: json,
      },
    );
  });
  listBrainEntries.mockImplementation(async () => {
    pagesRequest += 1;
    if (pagesRequest === 1) throw listingRefused('Service unavailable', 503);
    return listedFiles(filePage('notes/recovered.md', 'Recovered file'));
  });
  current.commands.insertContent('@');
  await screen.findByText('Unable to load mentions');
  fireEvent.keyDown(current.view.dom, { key: 'Escape' });
  current.commands.clearContent();

  current.commands.insertContent('@Rec');

  await screen.findByRole('option', { name: /Recovered file.*Files/ });
  expect(pagesRequest).toBe(2);
});

test('source mode does not activate @ suggestions', () => {
  const current = mount();
  setEditorSourceMode(current, true);
  current.commands.insertContent('@Al');
  expect(mentionSuggestionKey.getState(current.state)?.active).toBe(false);
  expect(document.querySelector('[data-suggestion-popup="document-mention"]')).toBeNull();
  expect(current.getText()).toBe('@Al');
});

test('shows cached files while people load and preserves keyboard selection on enrichment', async () => {
  const people = Promise.withResolvers<Response>();
  const pages = Promise.withResolvers<BrainListing>();
  const current = mount(async (input) => {
    if (isPeople(input)) return people.promise;
    return new Response(JSON.stringify({}));
  });
  listBrainEntries.mockReturnValue(pages.promise);
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(['plans/alex.mdx', 'plans/alex-second.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageTitles: new Map([
      ['plans/alex.mdx', 'Alex plan'],
      ['plans/alex-second.md', 'Alex second'],
    ]),
    pageExtensions: new Map([
      ['plans/alex.mdx', '.mdx'],
      ['plans/alex-second.md', '.md'],
    ]),
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(listBrainEntries).not.toHaveBeenCalled();
  current.commands.insertContent('@Al');
  await screen.findByRole('option', { name: /Alex plan.*Files/ });
  await act(async () => {
    fireEvent.keyDown(current.view.dom, { key: 'ArrowDown' });
  });
  const selected = screen.getByRole('option', { name: /Alex second.*Files/ });
  expect(selected.getAttribute('aria-selected')).toBe('true');
  await vi.waitFor(() =>
    expect(vi.mocked(fetch).mock.calls.some(([input]) => isPeople(input))).toBe(true),
  );
  await act(async () => {
    people.resolve(
      new Response(
        JSON.stringify({
          people: [],
          peopleComplete: false,
          candidates: [
            {
              userId,
              displayName: 'Alex',
              email: null,
              mentionToken: commentMentionToken(userId),
            },
          ],
        }),
        {
          headers: json,
        },
      ),
    );
  });
  await screen.findByRole('option', { name: /Alex.*People/ });
  expect(selected.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(current.view.dom, { key: 'Enter' });
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    text: 'Alex second',
    marks: [{ type: 'link', attrs: { href: './plans/alex-second.md' } }],
  });
  await act(async () => {
    pages.resolve(listedFiles());
  });
  expect(document.querySelector('[data-suggestion-popup="document-mention"]')).toBeNull();
});

test('cached file links remain selectable when live directory enrichment fails', async () => {
  const current = mount(async () => new Response(JSON.stringify({}), { status: 503 }));
  listBrainEntries.mockRejectedValue(listingRefused('Service unavailable', 503));
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(['cached.mdx']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageTitles: new Map([['cached.mdx', 'Cached title']]),
    pageExtensions: new Map([['cached.mdx', '.mdx']]),
  });
  current.commands.insertContent('@Ca');
  await screen.findByText('Unable to load mentions', {}, { timeout: 3_000 });
  fireEvent.click(screen.getByRole('option', { name: /Cached title.*Files/ }));
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    text: 'Cached title',
    marks: [{ type: 'link', attrs: { href: './cached.mdx' } }],
  });
});

test.each([
  {
    key: 'assetPaths' as const,
    path: 'images/chart space.pdf',
    title: 'chart space.pdf',
    href: '/images/chart%20space.pdf',
  },
  {
    key: 'filePaths' as const,
    path: 'diagrams/chart.mmd',
    title: 'chart.mmd',
    href: '/diagrams/chart.mmd',
  },
])('cached $key retain their real path on selection', async ({ key, path, title, href }) => {
  const current = mount(async () => new Response(JSON.stringify({}), { status: 503 }));
  listBrainEntries.mockRejectedValue(listingRefused('Service unavailable', 503));
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageTitles: new Map(),
    pageExtensions: new Map(),
    [key]: new Set([path]),
  });
  current.commands.insertContent('@chart');
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(`${title}.*Files`) }));
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    text: title,
    marks: [{ type: 'link', attrs: { href } }],
  });
});

test('reopened picker immediately shows cached people while the live roster revalidates', async () => {
  let peopleRequests = 0;
  const people = Promise.withResolvers<Response>();
  const current = mount(async (input) => {
    if (isPeople(input)) {
      peopleRequests += 1;
      if (peopleRequests === 1)
        return new Response(
          JSON.stringify({
            people: [],
            peopleComplete: false,
            candidates: [
              {
                userId,
                displayName: 'Alex cached',
                email: null,
                mentionToken: commentMentionToken(userId),
              },
            ],
          }),
          { headers: json },
        );
      return people.promise;
    }
    return new Response(JSON.stringify({}));
  });
  listBrainEntries.mockResolvedValue(listedFiles());
  await loadMentionPeople();
  revalidationWindowElapsed();
  current.commands.insertContent('@Alex');
  await screen.findByRole('option', { name: /Alex cached.*People/ });
  await vi.waitFor(() => expect(peopleRequests).toBe(2));
  await act(async () => {
    people.resolve(
      new Response(
        JSON.stringify({
          people: [],
          peopleComplete: false,
          candidates: [
            {
              userId: 'usr_9pt4mr8xv2nc',
              displayName: 'Alex new',
              email: null,
              mentionToken: commentMentionToken('usr_9pt4mr8xv2nc'),
            },
            {
              userId,
              displayName: 'Alex current',
              email: null,
              mentionToken: commentMentionToken(userId),
            },
          ],
        }),
        { headers: json },
      ),
    );
  });
  const retained = await screen.findByRole('option', { name: /Alex current.*People/ });
  expect(retained.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(current.view.dom, { key: 'Enter' });
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    type: 'userMention',
    attrs: { userId },
  });
});

test('enrichment retains a selected file even when the normal result cap would remove it', async () => {
  const people = Promise.withResolvers<Response>();
  const names = Array.from({ length: 8 }, (_, index) => `alex-${index}.md`);
  const current = mount(async (input) => {
    if (isPeople(input)) return people.promise;
    return new Response(JSON.stringify({}));
  });
  listBrainEntries.mockResolvedValue(
    listedFiles(...names.map((documentPath) => filePage(documentPath, documentPath))),
  );
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(names),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageTitles: new Map(names.map((name) => [name, name])),
    pageExtensions: new Map(names.map((name) => [name, '.md'])),
  });
  current.commands.insertContent('@Alex');
  await screen.findByRole('option', { name: /alex-7.*Files/ });
  for (let index = 0; index < 7; index++) fireEvent.keyDown(current.view.dom, { key: 'ArrowDown' });
  await vi.waitFor(() =>
    expect(vi.mocked(fetch).mock.calls.some(([input]) => isPeople(input))).toBe(true),
  );
  await act(async () => {
    people.resolve(
      new Response(
        JSON.stringify({
          people: [],
          peopleComplete: false,
          candidates: Array.from({ length: 8 }, (_, index) => ({
            userId: `usr_00000000000${index}`,
            displayName: `Alex ${index}`,
            email: null,
            mentionToken: commentMentionToken(`usr_00000000000${index}`),
          })),
        }),
        { headers: json },
      ),
    );
  });
  await screen.findByRole('option', { name: /Alex 0.*People/ });
  expect(screen.getByRole('option', { name: /alex-7.*Files/ }).getAttribute('aria-selected')).toBe(
    'true',
  );
  expect(screen.getAllByRole('option')).toHaveLength(8);
  fireEvent.keyDown(current.view.dom, { key: 'Enter' });
  expect(current.getText()).toBe('alex-7.md ');
});

test('remote text does not open a local @ popup', () => {
  const current = mount();
  current.view.dispatch(
    current.state.tr.insertText('@Al').setMeta(ySyncPluginKey, { isChangeOrigin: true }),
  );
  expect(mentionSuggestionKey.getState(current.state)?.active).toBe(false);
  expect(document.querySelector('[data-suggestion-popup="document-mention"]')).toBeNull();
});

test('switching to source mode closes an open picker and ignores a stale selection', async () => {
  const current = mount();
  current.commands.insertContent('@Al');
  const item = await screen.findByRole('option', { name: /Alex.*People/ });
  setEditorSourceMode(current, true);
  expect(document.querySelector('[data-suggestion-popup="document-mention"]')).toBeNull();
  fireEvent.click(item);
  expect(current.getText()).toBe('@Al');
  expect(mentionSuggestionKey.getState(current.state)?.active).toBe(false);
});

test('late results from an older query do not replace newer matches', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const first = Promise.withResolvers<BrainListing>();
  let pageRequests = 0;
  const response = (name: string) => listedFiles(filePage(`${name.toLowerCase()}.md`, name));
  const current = mount(async (input: string) => {
    return new Response(
      JSON.stringify(isPeople(input) ? { candidates: [], people: [], peopleComplete: false } : {}),
      {
        status: 200,
        headers: json,
      },
    );
  });
  listBrainEntries.mockImplementation(async () => {
    pageRequests += 1;
    if (pageRequests === 1) return first.promise;
    return response('Bob');
  });
  current.commands.insertContent('@A');
  await vi.waitFor(() => expect(pageRequests).toBe(1));
  const firstLoad = loadMentionPages();
  act(() => {
    setBrowserBrainId(BRAIN_B_ID);
    current.commands.deleteRange({ from: 2, to: 3 });
    current.commands.insertContent('B');
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mention-kind="file"]')?.textContent).toContain('Bob'),
  );
  await act(async () => {
    first.resolve(response('Alex'));
    await firstLoad;
  });
  expect(document.querySelector('[data-mention-kind="file"]')?.textContent).toContain('Bob');
  fireEvent.keyDown(current.view.dom, { key: 'Enter' });
  expect(current.getJSON().content?.[0].content?.[0]).toMatchObject({
    type: 'text',
    text: 'Bob',
    marks: [{ type: 'link', attrs: { href: './bob.md' } }],
  });
});

test('an item loaded for another project cannot be inserted', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const current = mount();
  current.commands.insertContent('@Al');
  const item = await screen.findByRole('option', { name: /Alex.*People/ });
  setBrowserBrainId(BRAIN_B_ID);
  fireEvent.click(item);
  expect(current.getText()).toBe('@Al');
});
