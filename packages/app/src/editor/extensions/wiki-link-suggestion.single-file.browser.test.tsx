import type { HeadingEntry } from '@inkeep/openknowledge-core';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, within } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { dynamicActivate } from '@/lib/activate-locale';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorSingleFileMode } from './editor-mode-context';
import { WikiLink } from './wiki-link';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-listing')>()),
  listBrainEntries,
}));

const listWikiLinkTargetHeadings = vi.hoisted(() =>
  vi.fn<(target: string) => Promise<HeadingEntry[]>>(),
);
vi.mock('@/lib/document-versions-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-versions-client')>()),
  listWikiLinkTargetHeadings,
}));

const NOTE = 'trip-notes';

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  docName: NOTE,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

type Host = 'desktop-single-file' | 'browser-single-file' | 'brain' | 'cloud-file-share';

let editor: Editor | null = null;

beforeEach(() => {
  setAdvertisedServerCapabilities({ linkGraph: false });
});

afterEach(async () => {
  cleanup();
  editor?.destroy();
  editor = null;
  Reflect.deleteProperty(window, 'okDesktop');
  setBrowserSingleFileSession(false);
  switchBrainScope(getBrainScope());
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
  listWikiLinkTargetHeadings.mockReset();
  __resetServerCapabilitiesStoreForTests();
  vi.restoreAllMocks();
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

function listOnlyTheNote(): void {
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        docName: NOTE,
        docExt: '.md',
        title: 'Trip notes',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
      },
    ]),
  );
}

function enterHost(host: Host): void {
  if (host === 'desktop-single-file') {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'lone-file', config: {} },
    });
  }
  if (host === 'browser-single-file') setBrowserSingleFileSession(true);
}

function Frame({ host, children }: { host: Host; children: ReactNode }) {
  if (host !== 'cloud-file-share') return children;
  return (
    <FileAccessContext value={SHARED_FILE}>
      <SingleFileModeProvider>{children}</SingleFileModeProvider>
    </FileAccessContext>
  );
}

async function openNote(host: Host): Promise<Editor> {
  enterHost(host);
  const created = new Editor({
    content: '<p></p>',
    extensions: [StarterKit, WikiLink.configure({ docName: NOTE })],
  });
  editor = created;
  if (host === 'cloud-file-share') setEditorSingleFileMode(created, true);
  renderWithI18n(
    <Frame host={host}>
      <EditorContent editor={created} />
    </Frame>,
  );
  act(() => {
    created.commands.focus('end');
  });
  await vi.waitFor(() => expect(created.view.hasFocus()).toBe(true));
  return created;
}

async function typeWikiQuery(query: string): Promise<void> {
  await userEvent.keyboard(`[[[[${query}`);
}

function announcement(listbox: HTMLElement): string | null {
  return listbox.querySelector('[aria-live="polite"]')?.textContent ?? null;
}

function wikiLinksIn(content: JSONContent): JSONContent['attrs'][] {
  const own = content.type === 'wikiLink' ? [content.attrs] : [];
  return [...own, ...(content.content ?? []).flatMap(wikiLinksIn)];
}

describe('the [[ fallback row in a local single-file window', () => {
  test.each(['desktop-single-file', 'browser-single-file'] as const)(
    '%s: the row offers to insert a link, names no file, and its announcement says the same',
    async (host) => {
      listOnlyTheNote();
      await openNote(host);

      await typeWikiQuery('pack');

      const listbox = await screen.findByRole('listbox');
      const row = within(listbox).getByRole('option');
      expect(row).toHaveAccessibleName('Insert link to “pack”');
      expect(listbox.textContent).not.toContain('pack.md');
      expect(listbox.textContent).not.toContain('Insert unresolved link');
      expect(announcement(listbox)).toBe('Insert link to “pack”');
    },
  );

  test('pressing Enter on the row inserts the link with the typed text as its label', async () => {
    listOnlyTheNote();
    const note = await openNote('desktop-single-file');

    await typeWikiQuery('Packing List');
    await screen.findByRole('option', { name: 'Insert link to “Packing List”' });
    await userEvent.keyboard('{Enter}');

    expect(wikiLinksIn(note.getJSON())).toEqual([
      expect.objectContaining({ target: 'packing-list', alias: 'Packing List', anchor: null }),
    ]);
  });

  test('clicking the row in a browser session inserts the same link', async () => {
    listOnlyTheNote();
    const note = await openNote('browser-single-file');

    await typeWikiQuery('Packing List');
    await userEvent.click(
      await screen.findByRole('option', { name: 'Insert link to “Packing List”' }),
    );

    expect(wikiLinksIn(note.getJSON())).toEqual([
      expect.objectContaining({ target: 'packing-list', alias: 'Packing List', anchor: null }),
    ]);
  });
});

describe('a failed page load in a local single-file window', () => {
  test.each(['desktop-single-file', 'browser-single-file'] as const)(
    '%s: says so with the row’s wording',
    async (host) => {
      listBrainEntries.mockRejectedValue(listingUnreachable());
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await openNote(host);

      await typeWikiQuery('pack');

      const listbox = await screen.findByRole('listbox');
      await vi.waitFor(() =>
        expect(listbox.textContent).toContain(
          'Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert a link.',
        ),
      );
      expect(listbox.textContent).not.toContain('unresolved');
    },
  );
});

describe('the [[ fallback row outside a local single-file window', () => {
  test.each(['brain', 'cloud-file-share'] as const)(
    '%s: the row keeps its unresolved-link wording and the file it would name',
    async (host) => {
      listOnlyTheNote();
      await openNote(host);

      await typeWikiQuery('pack');

      const listbox = await screen.findByRole('listbox');
      const row = within(listbox).getByRole('option');
      expect(row).toHaveAccessibleName('Insert unresolved link "pack" pack.md');
      expect(announcement(listbox)).toBe('Insert unresolved link "pack"');
    },
  );

  test('brain: a failed page load says so in English', async () => {
    listBrainEntries.mockRejectedValue(listingUnreachable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('brain');

    await typeWikiQuery('pack');

    const listbox = await screen.findByRole('listbox');
    expect(listbox.textContent).toContain(
      'Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert an unresolved link.',
    );
  });
});

describe('the [[ menu under a non-English locale', () => {
  test('the single-file row and a failed page load are not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listBrainEntries.mockRejectedValue(listingUnreachable());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('desktop-single-file');

    await typeWikiQuery('pack');

    const listbox = await screen.findByRole('listbox');
    const row = within(listbox).getByRole('option');
    expect(row.textContent).toContain('pack');
    expect(row.textContent).not.toContain('Insert link to');
    expect(listbox.textContent).toContain('[[');
    expect(listbox.textContent).not.toContain('Failed to load pages');
    expect(listbox.textContent).not.toContain('Press Escape');
  });

  test('the unresolved-link row in a brain window is not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listOnlyTheNote();
    await openNote('brain');

    await typeWikiQuery('pack');

    const row = within(await screen.findByRole('listbox')).getByRole('option');
    expect(row.textContent).toContain('pack');
    expect(row.textContent).not.toContain('Insert unresolved link');
  });

  test('a failed heading load is not shown in English', async () => {
    await act(() => dynamicActivate('fr'));
    listOnlyTheNote();
    listWikiLinkTargetHeadings.mockRejectedValue(new Error('headings unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openNote('desktop-single-file');

    await typeWikiQuery('notes#');

    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('[['));
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('notes');
    expect(status.textContent).not.toContain('Failed to load headings');
    expect(status.textContent).not.toContain('Press Escape');
  });
});
