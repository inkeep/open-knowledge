import type {
  CommentMention,
  CommentMentionCandidate,
} from '@inkeep/openknowledge-core/comments-api';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { setCommentsAvailable } from './provider';
import type { CommentsResult } from './v1-client';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => `${text}${part}${values[index] ?? ''}`, ''),
  }),
}));

const shelby = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Shelby',
  email: 'shelby@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};
const listCandidates = vi.fn<() => Promise<CommentsResult<readonly CommentMentionCandidate[]>>>();

function named(candidates: readonly CommentMentionCandidate[]) {
  return candidates.map(({ userId, displayName }) => ({ userId, displayName, removed: false }));
}

function answerPeopleRequests(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      const { pathname } = new URL(String(url), window.location.href);
      if (!pathname.endsWith('/comments/mention-candidates'))
        throw new Error(`unexpected request to ${pathname}`);
      const result = await listCandidates();
      if (result.ok)
        return Response.json({
          candidates: result.value,
          people: named(result.value),
          peopleComplete: false,
        });
      return Response.json(
        { code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
        {
          status: result.status ?? 503,
          headers:
            result.retryAfterMs === undefined
              ? {}
              : { 'Retry-After': String(result.retryAfterMs / 1000) },
        },
      );
    }),
  );
}

const fetchPages = vi.fn(async () => [
  { documentPath: 'notes/plan.md', title: 'Plan', kind: 'page' },
  { documentPath: 'notes', title: 'Notes', kind: 'folder' },
]);
vi.doMock('../editor/extensions/wiki-link-suggestion', () => ({
  fetchPages,
  filterPages: (pages: unknown[]) => pages,
}));

beforeEach(() => {
  localStorage.clear();
  listCandidates.mockImplementation(async () => ({ ok: true, value: [shelby] }));
  answerPeopleRequests();
  setBrowserBrainId('project-a');
  setCommentsAvailable(true);
});
afterEach(async () => {
  const { __resetMentionDirectoryForTests } = await import('../editor/mentions/mention-discovery');
  const { __resetPageListCacheForTests } = await import('../editor/page-list-cache');
  __resetMentionDirectoryForTests();
  __resetPageListCacheForTests();
  listCandidates.mockReset();
  fetchPages.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
  cleanup();
});

function paragraph(field: HTMLElement): HTMLParagraphElement {
  const node = field.querySelector('p');
  if (!(node instanceof HTMLParagraphElement)) throw new Error('Missing editor paragraph');
  return node;
}

test('selecting a person records their ID and editing the tag removes its link', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  let current: { body: string; mentions: readonly CommentMention[] } = { body: '', mentions: [] };
  function Harness() {
    const [draft, setDraft] = useState(current);
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          current = next;
          setDraft(next);
        }}
        onSubmit={() => {}}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    );
  }
  render(<Harness />);
  const field = screen.getByRole('textbox', { name: 'Comment' });
  paragraph(field).textContent = 'Hi @She';
  fireEvent.input(field);
  fireEvent.click(await screen.findByRole('option', { name: 'Mention Shelby' }));

  expect(field.textContent).toBe('Hi Shelby');
  expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Shelby');
  expect(current.mentions).toEqual([{ userId: 'usr_7km2xp9qa4ls', start: 3, end: 9 }]);

  paragraph(field).textContent = 'Hi Shelbxy';
  fireEvent.input(field);
  await waitFor(() => expect(current.mentions).toEqual([]));
});

test('selecting a file keeps a typed reference through edits around its label', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  let current: { body: string; mentions: readonly CommentMention[] } = { body: '', mentions: [] };
  function Harness() {
    const [draft, setDraft] = useState(current);
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          current = next;
          setDraft(next);
        }}
        onSubmit={() => {}}
        audience="private"
        ariaLabel="Private comment"
        placeholder="Private comment"
      />
    );
  }
  render(<Harness />);
  const field = screen.getByRole('textbox', { name: 'Private comment' });
  paragraph(field).textContent = 'See @notes/';
  fireEvent.input(field);
  fireEvent.click(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' }));

  expect(current).toEqual({
    body: 'See Plan',
    mentions: [{ kind: 'file', target: 'notes/plan.md', anchor: null, start: 4, end: 8 }],
  });
  expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
  paragraph(field).insertBefore(document.createTextNode('Please '), paragraph(field).firstChild);
  fireEvent.input(field);
  await waitFor(() =>
    expect(current.mentions).toEqual([
      { kind: 'file', target: 'notes/plan.md', anchor: null, start: 11, end: 15 },
    ]),
  );
  paragraph(field).appendChild(document.createTextNode('s'));
  fireEvent.input(field);
  await waitFor(() =>
    expect(current.mentions).toEqual([
      { kind: 'file', target: 'notes/plan.md', anchor: null, start: 11, end: 15 },
    ]),
  );
  paragraph(field).textContent = 'Please See Plon';
  fireEvent.input(field);
  await waitFor(() => expect(current.mentions).toEqual([]));
});

test('IME Enter does not select a mention or submit', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const submit = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState<{ body: string; mentions: readonly CommentMention[] }>({
      body: '',
      mentions: [],
    });
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={setDraft}
        onSubmit={submit}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    );
  }
  render(<Harness />);
  const field = screen.getByRole('textbox', { name: 'Comment' });
  paragraph(field).textContent = '@She';
  fireEvent.input(field);
  await screen.findByRole('option', { name: 'Mention Shelby' });
  field.focus();
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  expect(field.textContent).toBe('@She');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('option', { name: 'Mention Shelby' }));
  expect(field.textContent).toBe('Shelby');
  expect(submit).not.toHaveBeenCalled();
});

function pasteHtml(field: HTMLElement, html: string, plain: string): void {
  fireEvent.paste(field, {
    clipboardData: {
      types: ['text/html', 'text/plain'],
      getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? plain : ''),
    },
  });
}

const COPIED_MENTION_HTML =
  '<p>ask <span data-user-id="usr_7km2xp9qa4ls" data-user-mention="">Shelby Woods</span> about it</p>';

async function renderCommentInput() {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const drafts: { body: string; mentions: readonly CommentMention[] }[] = [];
  function Harness({ audience }: { audience: 'shared' | 'private' }) {
    const [draft, setDraft] = useState<{ body: string; mentions: readonly CommentMention[] }>({
      body: '',
      mentions: [],
    });
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          drafts.push(next);
          setDraft(next);
        }}
        onSubmit={() => {}}
        audience={audience}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    );
  }
  const view = render(<Harness audience="shared" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    field: screen.getByRole('textbox', { name: 'Comment' }),
    drafts,
    makePrivate: () => view.rerender(<Harness audience="private" />),
  };
}

test('pasting a copied mention of a member creates a comment mention', async () => {
  const { field, drafts } = await renderCommentInput();

  pasteHtml(field, COPIED_MENTION_HTML, 'ask Shelby Woods about it');

  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({
      body: 'ask Shelby about it',
      mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 4, end: 10 }],
    }),
  );
  expect(field.querySelector('[data-comment-person="usr_7km2xp9qa4ls"]')?.textContent).toBe(
    'Shelby',
  );
});

test('pasting a copied mention into a comment switched to private keeps only the name', async () => {
  const { field, drafts, makePrivate } = await renderCommentInput();
  makePrivate();

  pasteHtml(field, COPIED_MENTION_HTML, 'ask Shelby Woods about it');

  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({ body: 'ask Shelby Woods about it', mentions: [] }),
  );
  expect(field.querySelector('[data-comment-person]')).toBeNull();
});

test('pasting plain text with a member token creates a comment mention', async () => {
  const { field, drafts } = await renderCommentInput();

  pasteHtml(field, '', 'ask <@usr_7km2xp9qa4ls> about it');

  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({
      body: 'ask Shelby about it',
      mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 4, end: 10 }],
    }),
  );
});

function PeopleHarness({
  CommentMentionInput,
}: {
  CommentMentionInput: typeof import('./CommentMentionInput').CommentMentionInput;
}) {
  const [draft, setDraft] = useState<{ body: string; mentions: readonly CommentMention[] }>({
    body: '',
    mentions: [],
  });
  return (
    <CommentMentionInput
      value={draft.body}
      mentions={draft.mentions}
      onChange={setDraft}
      onSubmit={() => {}}
      ariaLabel="Comment"
      placeholder="Comment"
    />
  );
}

async function typeQuery(text: string) {
  const field = screen.getByRole('textbox', { name: 'Comment' });
  paragraph(field).textContent = text;
  fireEvent.input(field);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test('opens with the people already known for this project while they revalidate', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { loadMentionPeople, MENTION_PEOPLE_REVALIDATE_MS } = await import(
    '../editor/mentions/mention-discovery'
  );
  await loadMentionPeople();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
  listCandidates.mockImplementation(() => new Promise(() => {}));
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(screen.getByRole('option', { name: 'Mention Shelby' })).toBeTruthy();
  expect(screen.queryByText('Loading...')).toBeNull();
  expect(listCandidates).toHaveBeenCalledTimes(2);
});

test('explains missing people after a failed load and loads them on Retry', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const unavailable = {
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
    retryAfterMs: 0,
  } as const;
  listCandidates.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable);
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(await screen.findByText('Unable to load mentions')).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Mention Shelby' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

  expect(await screen.findByRole('option', { name: 'Mention Shelby' })).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(listCandidates).toHaveBeenCalledTimes(3);
});

test('keeps showing known people when a revalidation fails', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { loadMentionPeople, MENTION_PEOPLE_REVALIDATE_MS } = await import(
    '../editor/mentions/mention-discovery'
  );
  await loadMentionPeople();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
  listCandidates.mockResolvedValue({
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
    retryAfterMs: 0,
  });
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Mention Shelby' })).toBeTruthy();
});

test('reads files from the project file list instead of fetching them per keystroke', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { currentMentionScope } = await import('../editor/mentions/mention-discovery');
  const { setPageListCache } = await import('../editor/page-list-cache');
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(['notes/plan.md']),
    folderPaths: new Set(['notes']),
    pagesBySlug: new Map(),
    pageTitles: new Map([['notes/plan.md', 'Plan']]),
    pageExtensions: new Map([['notes/plan.md', '.md']]),
  });
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  for (const text of ['See @', 'See @n', 'See @no', 'See @notes/']) await typeQuery(text);

  expect(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' })).toBeTruthy();
  expect(fetchPages).not.toHaveBeenCalled();
});

test('without a cached file list, one @ session loads files once', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  for (const text of ['See @', 'See @n', 'See @no', 'See @notes/']) await typeQuery(text);

  expect(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' })).toBeTruthy();
  expect(fetchPages).toHaveBeenCalledTimes(1);
});

const DAY_MS = 24 * 60 * 60 * 1000;
const priya = {
  userId: 'usr_3rt8vn1wb6yq',
  displayName: 'Priya',
  email: null,
  mentionToken: '<@usr_3rt8vn1wb6yq>',
};

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

function signInAs(principalId: string): string {
  setBrowserBrainId(null);
  setBrowserBrainId(LOCAL_BRAIN);
  bindBrowserBrainPrincipal({
    id: principalId,
    display_name: principalId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  return `ok@local/${LOCAL_BRAIN}:cache-v1:mention-people:4`;
}

function persistedPeople(savedAt: number, candidates: unknown, people: unknown = []): string {
  return JSON.stringify({
    savedAt,
    expiresAt: savedAt + 7 * DAY_MS,
    value: { candidates, people },
  });
}

async function reloadPage(): Promise<void> {
  const { __resetMentionDirectoryForTests } = await import('../editor/mentions/mention-discovery');
  cleanup();
  __resetMentionDirectoryForTests();
}

test('after a reload the composer shows the persisted people at once and then revalidates them', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { loadMentionPeople } = await import('../editor/mentions/mention-discovery');
  const key = signInAs('ada');
  await loadMentionPeople();
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
    savedAt: expect.any(Number),
    expiresAt: expect.any(Number),
    value: { candidates: [shelby], people: named([shelby]), peopleComplete: false },
  });

  await reloadPage();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
  let release!: (result: CommentsResult<readonly CommentMentionCandidate[]>) => void;
  listCandidates.mockImplementation(() => {
    const { promise, resolve } =
      Promise.withResolvers<CommentsResult<readonly CommentMentionCandidate[]>>();
    release = resolve;
    return promise;
  });
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @');

  expect(screen.getByRole('option', { name: 'Mention Shelby' })).toBeTruthy();
  expect(screen.queryByText('Loading...')).toBeNull();
  expect(listCandidates).toHaveBeenCalledTimes(2);

  await act(async () => release({ ok: true, value: [shelby, priya] }));
  expect(await screen.findByRole('option', { name: 'Mention Priya' })).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
    savedAt: now + 10 * 60_000,
    expiresAt: now + 10 * 60_000 + 7 * DAY_MS,
    value: { candidates: [shelby, priya], people: named([shelby, priya]), peopleComplete: false },
  });
});

test('a reload during an outage still offers the persisted people', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { loadMentionPeople } = await import('../editor/mentions/mention-discovery');
  signInAs('ada');
  await loadMentionPeople();
  await reloadPage();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
  listCandidates.mockResolvedValue({
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
    retryAfterMs: 0,
  });
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Mention Shelby' })).toBeTruthy();
});

test('a persisted list older than seven days is not shown and is removed', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const key = signInAs('ada');
  localStorage.setItem(key, persistedPeople(Date.now() - 8 * DAY_MS, [shelby]));
  listCandidates.mockImplementation(() => new Promise(() => {}));
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(screen.getByText('Loading...')).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Mention Shelby' })).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
});

test.each([
  ['text that is not JSON', 'not json'],
  ['a person without a name', persistedPeople(Date.now(), [{ userId: 'x' }])],
  ['a list in place of the record', JSON.stringify([shelby])],
])('persisted people holding %s are ignored and removed', async (_label, raw) => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const key = signInAs('ada');
  localStorage.setItem(key, raw);
  listCandidates.mockImplementation(() => new Promise(() => {}));
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @She');

  expect(screen.getByText('Loading...')).toBeTruthy();
  expect(localStorage.getItem(key)).toBeNull();
});

test('people are not persisted without a project or a signed-in account', async () => {
  const { loadMentionPeople, __resetMentionDirectoryForTests } = await import(
    '../editor/mentions/mention-discovery'
  );
  await loadMentionPeople();
  expect(localStorage.length).toBe(0);

  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  await loadMentionPeople();
  expect(localStorage.length).toBe(0);
});

test('a reload within a minute of the last save still revalidates the persisted people', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const { loadMentionPeople } = await import('../editor/mentions/mention-discovery');
  signInAs('ada');
  listCandidates.mockImplementation(async () => ({ ok: true, value: [shelby, priya] }));
  await loadMentionPeople();

  await reloadPage();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
  listCandidates.mockImplementation(async () => ({ ok: true, value: [priya] }));
  render(<PeopleHarness CommentMentionInput={CommentMentionInput} />);
  await typeQuery('Hi @');

  await waitFor(() => expect(screen.queryByRole('option', { name: 'Mention Shelby' })).toBeNull());
  expect(screen.getByRole('option', { name: 'Mention Priya' })).toBeTruthy();
  expect(listCandidates).toHaveBeenCalledTimes(2);
});

test('reading the persisted people starts no people request', async () => {
  const { cachedMentionPeopleFresh, getCachedMentionPeople, getCachedMentionPerson } = await import(
    '../editor/mentions/mention-discovery'
  );
  const key = signInAs('ada');
  localStorage.setItem(key, persistedPeople(Date.now() - 60_000, [shelby], named([shelby])));

  expect(getCachedMentionPeople()).toEqual([shelby]);
  expect(getCachedMentionPerson(shelby.userId)).toEqual({
    userId: shelby.userId,
    displayName: 'Shelby',
    removed: false,
  });
  expect(cachedMentionPeopleFresh()).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(listCandidates).not.toHaveBeenCalled();
});

test('a private composer starts no people request when a list is persisted', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const key = signInAs('ada');
  localStorage.setItem(key, persistedPeople(Date.now() - 60_000, [shelby]));

  render(
    <CommentMentionInput
      value=""
      mentions={[]}
      onChange={() => {}}
      onSubmit={() => {}}
      audience="private"
      ariaLabel="Private comment"
      placeholder="Private comment"
    />,
  );
  await screen.findByRole('textbox', { name: 'Private comment' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(listCandidates).not.toHaveBeenCalled();
});

test('ordinary pastes join the current paragraph rather than creating new blocks', async () => {
  const { field } = await renderCommentInput();
  pasteHtml(field, '', 'Hello ');
  pasteHtml(field, '', 'world');
  expect(field.querySelectorAll('p')).toHaveLength(1);
  expect(field.textContent).toBe('Hello world');
});

test('Mod+Enter submits from a list without inserting another item', async () => {
  const { CommentMentionInput } = await import('./CommentMentionInput');
  const submit = vi.fn();
  render(
    <CommentMentionInput
      value="- item"
      mentions={[]}
      onChange={() => {}}
      onSubmit={submit}
      focusOnMount="end"
      ariaLabel="List comment"
      placeholder="Comment"
    />,
  );
  const field = screen.getByRole('textbox', { name: 'List comment' });
  fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
  expect(submit).toHaveBeenCalledOnce();
  expect(field.querySelectorAll('li')).toHaveLength(1);
});

test('pasting only horizontal whitespace inserts it once', async () => {
  const { field } = await renderCommentInput();
  pasteHtml(field, '', 'left');
  pasteHtml(field, '', '   ');
  expect(field.textContent).toBe('left   ');
});
