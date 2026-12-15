import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { type Content, Editor, type Extensions } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useEffect } from 'react';
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
  MENTION_PEOPLE_REVALIDATE_MS,
} from '../mentions/mention-discovery';
import { sharedExtensions } from './shared';
import { UserMention } from './user-mention';

const userId = 'usr_7km2xp9qa4ls';
const json = { 'content-type': 'application/json' };
let editor: Editor | undefined;

interface ListedPerson {
  readonly userId: string;
  readonly displayName: string;
  readonly removed?: boolean;
}

function listed(...people: readonly ListedPerson[]) {
  return {
    candidates: people
      .filter((person) => person.removed !== true)
      .map(({ userId: id, displayName }) => ({
        userId: id,
        displayName,
        email: null,
        mentionToken: `<@${id}>`,
      })),
    people: people.map(({ userId: id, displayName, removed = false }) => ({
      userId: id,
      displayName,
      removed,
    })),
    peopleComplete: true,
  };
}

beforeEach(() => {
  setBrowserBrainId('project-a');
  setCommentsAvailable(true);
});

afterEach(() => {
  editor?.destroy();
  editor = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
  document.body.replaceChildren();
});

function mount(
  id = userId,
  { before, after }: { readonly before?: string; readonly after?: string } = {},
) {
  const host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({
    element: host,
    extensions: [StarterKit, UserMention],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            ...(before ? [{ type: 'text', text: before }] : []),
            { type: 'userMention', attrs: { userId: id } },
            ...(after ? [{ type: 'text', text: after }] : []),
          ],
        },
      ],
    },
  });
  return host;
}

test('shows current person name without @ and keeps identity after a rename', async () => {
  let displayName = 'Alex';
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(listed({ userId, displayName })), {
          status: 200,
          headers: json,
        }),
    ),
  );
  const host = mount();
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alex'),
  );
  displayName = 'Alexandra';
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alexandra'),
  );
  expect(editor?.getJSON().content?.[0].content?.[0].attrs).toMatchObject({ userId });
});

describe('person mention layout under the app stylesheet', () => {
  let appStylesheet = '';

  beforeAll(async () => {
    appStylesheet = await commands.buildAppStylesheet();
  });

  function applyAppStylesheet() {
    expect(appStylesheet, 'the app stylesheet was built').not.toBe('');
    const stylesheet = document.createElement('style');
    stylesheet.textContent = appStylesheet;
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());
  }

  test('a wrapped person mention highlights each line of the resolved name', async () => {
    applyAppStylesheet();

    const displayName = 'Ivy Winterbourne';
    offerPeople({ userId, displayName });
    const host = mount();
    host.style.padding = '12px';
    host.style.backgroundColor = 'var(--background)';
    const name = page.getByText(displayName, { exact: true });
    await expect.element(name).toBeVisible();
    await document.fonts.ready;
    const range = document.createRange();
    range.selectNodeContents(name.element());
    host.style.boxSizing = 'content-box';
    host.style.width = `${Math.floor(range.getBoundingClientRect().width * 0.9)}px`;

    const words = document.createTreeWalker(name.element(), NodeFilter.SHOW_TEXT);
    const lines: DOMRect[] = [];
    for (let word = words.nextNode(); word; word = words.nextNode()) {
      range.selectNodeContents(word);
      lines.push(...Array.from(range.getClientRects()).filter((rect) => rect.width > 0));
    }
    expect(lines, 'the full name wraps onto two lines').toHaveLength(2);
    const [first, second] = lines;
    expect(first.bottom).toBeLessThanOrEqual(second.top);
    expect(first.right).toBeLessThan(second.right);

    const png = await page.screenshot({ element: host, scale: 'css', save: false });
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    assert(context);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const box = host.getBoundingClientRect();
    const pixel = (x: number, y: number) => [
      ...context.getImageData(Math.floor(x - box.left), Math.floor(y - box.top), 1, 1).data,
    ];
    const pageFill = pixel(box.left + 2, box.top + 2);
    for (const line of lines) {
      const left = Math.ceil(line.left - box.left);
      const top = Math.ceil(line.top - box.top);
      const width = Math.floor(line.width);
      const height = Math.floor(line.height);
      const { data } = context.getImageData(left, top, width, height);
      let filled = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (pageFill.some((channel, k) => channel !== data[i + k])) filled++;
      }
      expect(filled, 'the word has a visible highlight behind its letters').toBeGreaterThan(
        width * height * 0.5,
      );
    }
    const besideShortWord = pixel((first.right + second.right) / 2, first.top + first.height / 2);
    expect(besideShortWord, 'empty space beside the shorter word shows the page').toEqual(pageFill);
  });

  test('a right-to-left person name stays before the punctuation that follows it', async () => {
    applyAppStylesheet();

    const displayName = 'سارة';
    offerPeople({ userId, displayName });
    const host = mount(userId, { before: 'Assigned to ', after: ' - مراجعة' });
    const name = page.getByText(displayName, { exact: true });
    await expect.element(name).toBeVisible();

    const following = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let hyphen: DOMRect | undefined;
    for (let text = following.nextNode(); text; text = following.nextNode()) {
      const at = text.textContent?.indexOf('-') ?? -1;
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      hyphen = range.getBoundingClientRect();
    }
    assert(hyphen, 'the hyphen after the mention is rendered');
    expect(hyphen.width).toBeGreaterThan(0);
    const mention = name.element().getBoundingClientRect();
    expect(mention.top, 'mention and hyphen share a line').toBeLessThan(hyphen.bottom);
    expect(mention.bottom).toBeGreaterThan(hyphen.top);
    expect(mention.right, 'the mention reads before the hyphen').toBeLessThanOrEqual(hyphen.left);
  });

  test('punctuation inside a person name follows the name, not the interface language', async () => {
    applyAppStylesheet();
    const root = document.documentElement;
    const interfaceDirection = root.getAttribute('dir');
    root.dir = 'rtl';
    onTestFinished(() =>
      interfaceDirection === null
        ? root.removeAttribute('dir')
        : root.setAttribute('dir', interfaceDirection),
    );

    const displayName = 'Alex Jr.';
    offerPeople({ userId, displayName });
    mount(userId, { before: 'Assigned to ', after: ' today' });
    const name = page.getByText(displayName, { exact: true });
    await expect.element(name).toBeVisible();

    const text = name.element().firstChild;
    assert(text instanceof Text, 'the name is rendered as text');
    const glyph = (at: number) => {
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      return range.getBoundingClientRect();
    };
    const period = glyph(displayName.indexOf('.'));
    const lastLetter = glyph(displayName.indexOf('r'));
    expect(period.left, 'the period sits after the last letter').toBeGreaterThan(lastLetter.left);
  });

  test('the picker for a wrapped Unknown user mention opens at the line that was clicked', async () => {
    applyAppStylesheet();

    offerPeople({ userId, displayName: 'Jane Doe' });
    const instance = await mountInApp(neverSeen, true, {
      extensions: [StarterKit, UserMention],
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Ask the reviewer about ' },
              { type: 'userMention', attrs: { userId: neverSeen } },
            ],
          },
        ],
      },
    });
    const chip = page.getByRole('button', { name: /^Unknown user/ });
    await expect.element(chip).toBeVisible();
    await document.fonts.ready;
    const mention = chip.element();
    const name = mention.firstChild;
    assert(name instanceof Text, 'the mention name is rendered as text');
    const firstWord = document.createRange();
    firstWord.setStart(name, 0);
    firstWord.setEnd(name, 'Unknown'.length);
    const paragraph = mention.parentElement;
    assert(paragraph, 'the mention sits in a paragraph');
    const frame = instance.view.dom.parentElement;
    assert(frame, 'the editor is mounted in a frame');
    frame.style.width = 'max-content';
    const lineEnd = paragraph.getBoundingClientRect().right;
    const breakAt =
      (firstWord.getBoundingClientRect().right + mention.getBoundingClientRect().right) / 2;
    frame.style.width = `${frame.getBoundingClientRect().width - (lineEnd - breakAt)}px`;

    const fragments = Array.from(mention.getClientRects());
    expect(fragments, 'the mention wraps onto two lines').toHaveLength(2);
    const [first, second] = fragments;
    expect(first.left, 'the two lines do not overlap horizontally').toBeGreaterThan(second.right);
    const box = mention.getBoundingClientRect();
    const x = first.left + first.width / 2;
    const y = first.top + first.height / 2;
    expect(document.elementFromPoint(x, y)?.closest('[data-user-mention]')).toBe(mention);
    await userEvent.click(chip, { position: { x: x - box.left, y: y - box.top } });

    await expect.element(page.getByRole('combobox', { name: 'Search people' })).toBeVisible();
    const picker = document.querySelector('[data-suggestion-popup="mention-correction"]');
    assert(picker, 'the picker is open');
    const placed = picker.getBoundingClientRect();
    expect(placed.top, 'the picker opens below the clicked line').toBeGreaterThanOrEqual(
      first.bottom,
    );
    expect(placed.top, 'the picker does not drop below the next line').toBeLessThan(second.bottom);

    const search = page.getByRole('combobox', { name: 'Search people' });
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(search).not.toBeInTheDocument();
    const [, next] = Array.from(mention.getClientRects());
    assert(next, 'the mention still wraps onto two lines');
    const nextBox = mention.getBoundingClientRect();
    const nextX = next.left + next.width / 2;
    const nextY = next.top + next.height / 2;
    expect(document.elementFromPoint(nextX, nextY)?.closest('[data-user-mention]')).toBe(mention);
    await userEvent.click(chip, { position: { x: nextX - nextBox.left, y: nextY - nextBox.top } });
    await expect.element(search).toBeVisible();
    const reopened = document.querySelector('[data-suggestion-popup="mention-correction"]');
    assert(reopened, 'the picker is open again');
    const beside = reopened.getBoundingClientRect();
    expect(
      beside.top >= next.bottom || beside.bottom <= next.top,
      'the picker opens at the second line',
    ).toBe(true);
  });
});

test('window focus re-reads the people list at most once per revalidation window', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const fetchMock = vi.fn(
    async (_request: RequestInfo | URL) =>
      new Response(JSON.stringify(listed({ userId, displayName: 'Alex' })), {
        status: 200,
        headers: json,
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const host = mount();
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alex'),
  );
  const mentionReads = () =>
    fetchMock.mock.calls.filter(([request]) => {
      const url = new URL(request instanceof Request ? request.url : request, location.origin);
      return url.pathname === '/v1/local/comments/mention-candidates';
    }).length;
  expect(mentionReads()).toBe(1);
  for (const elapsed of [5_000, 20_000, MENTION_PEOPLE_REVALIDATE_MS - 1_000]) {
    clock.mockReturnValue(now + elapsed);
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(mentionReads()).toBe(1);
  clock.mockReturnValue(now + MENTION_PEOPLE_REVALIDATE_MS);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(mentionReads()).toBe(2));
});

test('uses a cached display name without fetching on node construction', async () => {
  setBrowserBrainId('picker-name-project');
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(listed({ userId, displayName: 'Alex' })), {
          status: 200,
          headers: json,
        }),
    ),
  );
  await loadMentionPeople();
  let release: (response: Response) => void = () => {};
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      release = resolve;
      return promise;
    }),
  );
  const host = mount();
  expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alex');
  expect(fetch).not.toHaveBeenCalled();
  release(
    new Response(JSON.stringify(listed({ userId, displayName: 'Alex' })), {
      status: 200,
      headers: json,
    }),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alex'),
  );
});

test('shows a loading placeholder instead of Unknown user while the people list loads', async () => {
  const { fetchMock, release } = heldPeopleResponse();
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  expect(mention()?.querySelector('[aria-hidden="true"]')?.textContent).toBe('…');
  expect(mention()?.querySelector('.sr-only')?.textContent).toBe('Loading name…');
  expect(mention()?.getAttribute('data-pending')).toBe('true');
  expect(mention()?.getAttribute('data-unavailable')).toBe('false');
  expect(mention()?.getAttribute('aria-busy')).toBe('true');
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  release([{ userId, displayName: 'Alex' }]);
  await vi.waitFor(() => expect(mention()?.textContent).toBe('Alex'));
  expect(mention()?.getAttribute('data-pending')).toBe('false');
  expect(mention()?.hasAttribute('aria-busy')).toBe(false);
});

test('waits for the brain directory to become available before naming a mention', async () => {
  __resetCommentsAvailabilityForTests();
  const { fetchMock, release } = heldPeopleResponse();
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  expect(mention()?.getAttribute('data-pending')).toBe('true');
  expect(mention()?.getAttribute('data-unavailable')).toBe('false');
  expect(fetchMock).not.toHaveBeenCalled();
  setCommentsAvailable(true);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  release([{ userId, displayName: 'Alex' }]);
  await vi.waitFor(() => expect(mention()?.textContent).toBe('Alex'));
});

test('shows Unknown user once the brain is known to have no people directory', async () => {
  setCommentsAvailable(false);
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  expect(mention()?.textContent).toBe('Unknown user');
  expect(mention()?.getAttribute('data-correctable')).toBe('false');
  expect(mention()?.hasAttribute('title')).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a people list that cannot be read shows Unknown user without offering to change the mention', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({}), { status: 500, headers: json })),
  );
  const instance = await mountInApp(userId);
  const chip = page.getByText('Unknown user');
  await expect.element(chip).toBeVisible();
  await expect.element(chip).not.toHaveAttribute('title');
  await expect.element(chip).toHaveAttribute('data-correctable', 'false');
  await chip.click();
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
  expect(mentionedId(instance)).toBe(userId);
});

test('Space on a selected Unknown user mention opens the picker too', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  const instance = await mountInApp(neverSeen);
  await expect.element(page.getByRole('button', { name: /^Unknown user/ })).toBeVisible();
  await selectNode(instance, 5);
  await userEvent.keyboard(' ');
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  expect(mentionedId(instance)).toBe(neverSeen);
});

test('a brain from before the people field still names mentions from its candidates', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [
              { userId, displayName: 'Alex', email: null, mentionToken: `<@${userId}>` },
            ],
          }),
          { status: 200, headers: json },
        ),
    ),
  );
  const host = mount();
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.textContent).toBe('Alex'),
  );
});

test('a brain from before the people field offers no change for a mention it cannot name', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [
              { userId, displayName: 'Alex', email: null, mentionToken: `<@${userId}>` },
            ],
          }),
          { status: 200, headers: json },
        ),
    ),
  );
  const host = mount(neverSeen);
  const mention = () => host.querySelector('[data-user-mention]');
  await vi.waitFor(() => expect(mention()?.getAttribute('data-pending')).toBe('false'));
  expect(mention()?.textContent).toBe('Unknown user');
  expect(mention()?.getAttribute('data-correctable')).toBe('false');
});

test('a list the brain says was cut short still names people but offers no change for a mention it cannot name', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ...listed({ userId, displayName: 'Alex' }), peopleComplete: false }),
          { status: 200, headers: json },
        ),
    ),
  );
  const named = mount();
  await vi.waitFor(() =>
    expect(named.querySelector('[data-user-mention]')?.textContent).toBe('Alex'),
  );
  editor?.destroy();
  const host = mount(neverSeen);
  const mention = () => host.querySelector('[data-user-mention]');
  await vi.waitFor(() => expect(mention()?.getAttribute('data-pending')).toBe('false'));
  expect(mention()?.textContent).toBe('Unknown user');
  expect(mention()?.getAttribute('data-correctable')).toBe('false');
});

test('a person missing from a loaded list stays Unknown user while the list is read again', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(listed()), { status: 200, headers: json })),
  );
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  await vi.waitFor(() => expect(mention()?.getAttribute('data-unavailable')).toBe('true'));
  const { fetchMock } = heldPeopleResponse();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MENTION_PEOPLE_REVALIDATE_MS);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  expect(mention()?.textContent).toBe('Unknown user');
  expect(mention()?.getAttribute('data-pending')).toBe('false');
});

test('keeps unresolved user identity without exposing an ID as the rendered label', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(listed()), { status: 200, headers: json })),
  );
  const host = mount();
  await vi.waitFor(() =>
    expect(host.querySelector('[data-user-mention]')?.getAttribute('data-unavailable')).toBe(
      'true',
    ),
  );
  expect(host.textContent).not.toContain(userId);
  expect(editor?.getJSON().content?.[0].content?.[0].attrs).toMatchObject({ userId });
});

test('ignores a name lookup finishing after a brain change', async () => {
  let release: (response: Response) => void = () => {};
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      release = resolve;
      return promise;
    }),
  );
  setBrowserBrainId('a');
  const host = mount();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  setBrowserBrainId('b');
  release(
    new Response(JSON.stringify(listed({ userId, displayName: 'Private Alex' })), {
      status: 200,
      headers: json,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.textContent).not.toContain('Private Alex');
});

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

function reloadWithPersistedName(displayName: string): void {
  setBrowserBrainId(null);
  setBrowserBrainId(LOCAL_BRAIN);
  bindBrowserBrainPrincipal({
    id: 'ada',
    display_name: 'Ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  const savedAt = Date.now() - 10 * 60_000;
  localStorage.setItem(
    `ok@local/${LOCAL_BRAIN}:cache-v1:mention-people:4`,
    JSON.stringify({
      savedAt,
      expiresAt: savedAt + 7 * 24 * 60 * 60_000,
      value: listed({ userId, displayName }),
    }),
  );
}

function heldPeopleResponse() {
  let release: (people: readonly ListedPerson[]) => void = () => {};
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        release = (people) =>
          resolve(new Response(JSON.stringify(listed(...people)), { status: 200, headers: json }));
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, release: (people: readonly ListedPerson[]) => release(people) };
}

test('after a reload a persisted name shows at once and follows a rename when the list revalidates', async () => {
  reloadWithPersistedName('Sheila Lee');
  const { fetchMock, release } = heldPeopleResponse();
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  expect(mention()?.textContent).toBe('Sheila Lee');
  expect(mention()?.getAttribute('data-unavailable')).toBe('false');

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  release([{ userId, displayName: 'Sheila Renamed' }]);
  await vi.waitFor(() => expect(mention()?.textContent).toBe('Sheila Renamed'));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('after a reload a persisted person removed from the brain becomes unavailable once the list revalidates', async () => {
  reloadWithPersistedName('Sheila Lee');
  const { fetchMock, release } = heldPeopleResponse();
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  expect(mention()?.textContent).toBe('Sheila Lee');

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  release([]);
  await vi.waitFor(() => expect(mention()?.getAttribute('data-unavailable')).toBe('true'));
  expect(mention()?.textContent).toBe('Unknown user');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

const neverSeen = 'usr_0km2xp9qa4ls';

function offerPeople(...people: readonly ListedPerson[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify(listed(...people)), { status: 200, headers: json }),
    ),
  );
}

async function mountInApp(
  id: string,
  editable = true,
  setup: { readonly extensions: Extensions; readonly content: Content } = {
    extensions: [StarterKit, UserMention],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Ask ' },
            { type: 'userMention', attrs: { userId: id } },
          ],
        },
      ],
    },
  },
): Promise<Editor> {
  let mounted: Editor | null = null;
  function MentionEditor() {
    const instance = useEditor({
      extensions: setup.extensions,
      immediatelyRender: true,
      editable,
      content: setup.content,
    });
    useEffect(() => {
      mounted = instance;
    }, [instance]);
    return <EditorContent editor={instance} />;
  }
  const view = renderWithI18n(<MentionEditor />);
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).not.toBeNull();
  if (mounted === null) throw new Error('The editor did not mount');
  editor = mounted;
  return mounted;
}

async function selectNode(instance: Editor, position: number): Promise<void> {
  instance.chain().focus().setNodeSelection(position).run();
  await expect.poll(() => document.activeElement).toBe(instance.view.dom);
  await new Promise((resolve) => requestAnimationFrame(resolve));
}

const mentionedId = (instance: Editor) =>
  instance.getJSON().content?.[0].content?.[1].attrs?.userId as string | undefined;

test('the picker announces No matches through a status region that stays in place while the query changes', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  await mountInApp(neverSeen);
  const chip = page.getByText('Unknown user');
  await expect.element(chip).toBeVisible();
  await chip.click();
  await expect.element(page.getByRole('option', { name: 'Jane Doe' })).toBeVisible();
  const status = document.querySelector('[role="dialog"] [role="status"]');
  expect(status?.textContent).toBe('');
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  await userEvent.keyboard('nobody');
  await expect.poll(() => status?.textContent).toBe('No matches');
  expect(document.querySelector('[role="dialog"] [role="status"]')).toBe(status);
});

test('a mention of someone who left the workspace shows their name, greyed and marked Deactivated', async () => {
  offerPeople({ userId, displayName: 'Jane Doe', removed: true });
  const host = mount();
  const mention = () => host.querySelector('[data-user-mention]');
  await vi.waitFor(() => expect(mention()?.getAttribute('data-deactivated')).toBe('true'));
  expect([...(mention()?.children ?? [])].map((part) => part.textContent)).toEqual([
    'Jane Doe',
    'Deactivated',
  ]);
  expect(mention()?.getAttribute('data-unavailable')).toBe('false');
});

test('an ID the brain never saw shows Unknown user, and the author chooses who it is for', async () => {
  offerPeople(
    { userId, displayName: 'Jane Doe' },
    { userId: 'usr_9hn4yr2tb6mw', displayName: 'Sam Roe' },
  );
  const instance = await mountInApp(neverSeen);
  const chip = page.getByText('Unknown user');
  await expect.element(chip).toBeVisible();
  await chip.click();
  const search = page.getByRole('combobox', { name: 'Search people' });
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('jane');
  await expect.element(page.getByRole('option', { name: 'Jane Doe' })).toBeVisible();
  await expect.element(page.getByRole('option', { name: 'Sam Roe' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => mentionedId(instance)).toBe(userId);
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText('Jane Doe')).toBeVisible();
  expect(instance.getText()).not.toContain(neverSeen);
});

test('Escape keeps an Unknown user mention as it was, and Enter on the selected mention reopens the picker', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  const instance = await mountInApp(neverSeen);
  await page.getByText('Unknown user').click();
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
  expect(mentionedId(instance)).toBe(neverSeen);
  await selectNode(instance, 5);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  await page.getByRole('option', { name: 'Jane Doe' }).click();
  await expect.poll(() => mentionedId(instance)).toBe(userId);
});

test('a read-only page shows Unknown user without offering to change it', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  await mountInApp(neverSeen, false);
  const chip = page.getByText('Unknown user');
  await expect.element(chip).toBeVisible();
  await expect.element(chip).not.toHaveAttribute('title');
  await chip.click();
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
});

test('Enter on a selected Unknown user mention in a list item opens the picker without splitting the item', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  const instance = await mountInApp(neverSeen, true, {
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(
      `- Ask <@${neverSeen}> today\n`,
    ) as Content,
  });
  await expect.element(page.getByRole('button', { name: /^Unknown user/ })).toBeVisible();
  let mentionAt = -1;
  instance.state.doc.descendants((node, pos) => {
    if (node.type.name === 'userMention') mentionAt = pos;
  });
  await selectNode(instance, mentionAt);
  const before = instance.getJSON();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  expect(instance.getJSON()).toEqual(before);
});

test('the picker counts as an open overlay and closes when focus moves back to the page', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  const instance = await mountInApp(neverSeen);
  await page.getByText('Unknown user').click();
  await expect.element(page.getByRole('combobox', { name: 'Search people' })).toHaveFocus();
  expect(isOverlayLayerOpen()).toBe(true);
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
  expect(document.activeElement).toBe(instance.view.dom);
  expect(isOverlayLayerOpen()).toBe(false);
  expect(mentionedId(instance)).toBe(neverSeen);
});

test('the picker closes when the app switches to another brain', async () => {
  offerPeople({ userId, displayName: 'Jane Doe' });
  await mountInApp(neverSeen);
  await page.getByText('Unknown user').click();
  await expect.element(page.getByRole('option', { name: 'Jane Doe' })).toBeVisible();
  switchBrainScope(getBrainScope());
  await expect
    .element(page.getByRole('combobox', { name: 'Search people' }))
    .not.toBeInTheDocument();
});
