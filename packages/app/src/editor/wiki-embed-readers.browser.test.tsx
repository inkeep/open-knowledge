import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, screen } from '@testing-library/react';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FileBubbleButtons } from './bubble-menu/FileBubbleButtons';
import { setEditorDocName } from './extensions/doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from './extensions/shared';
import { uploadAndInsert } from './image-upload';
import { lifecycleCloud } from './image-upload/cloud-lifecycle.test-helper';
import { __resetPageListCacheForTests, getPageListCache } from './page-list-cache';

const { listBrainEntries, filesChanged } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
  filesChanged: new Set<(channels: readonly string[]) => void>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));
vi.mock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: (listener: (channels: readonly string[]) => void) => {
    filesChanged.add(listener);
    return () => {
      filesChanged.delete(listener);
    };
  },
}));

const DOC_NAME = 'notes/readme';
const MARKDOWN = 'Before the file.\n\n![[spec.pdf]]\n';
const SPEC_BYTES = 12_345;

function editorExtensions() {
  return scopeExtensionsToDocument(sharedExtensions, DOC_NAME);
}

function parseLikeCloud(markdown: string) {
  return new MarkdownManager({ extensions: editorExtensions() }).parse(markdown, {
    sourcePath: DOC_NAME,
  });
}

function sizeLabelALocalBrainStores(): string {
  const parsed = new MarkdownManager({ extensions: editorExtensions() }).parse(MARKDOWN, {
    sourcePath: DOC_NAME,
    resolveEmbed: (target: string) => `assets/${target}`,
    resolveSize: () => SPEC_BYTES,
  });
  const size: unknown = parsed.content?.[1]?.attrs?.props?.size;
  if (typeof size !== 'string') throw new Error('a local parse stored no size for the file');
  return size;
}

const PAGE_ROW = {
  kind: 'document',
  docName: DOC_NAME,
  docExt: '.md',
  title: 'readme',
  isSymlink: false,
  canonicalDocName: null,
  targetPath: null,
} satisfies DocumentListEntry;

const SPEC_ROW = {
  kind: 'asset',
  path: 'assets/spec.pdf',
  docExt: '.pdf',
  assetExt: 'pdf',
  assetClass: 'pdf',
  size: SPEC_BYTES,
  modified: '2026-10-01T00:00:00.000Z',
  isSymlink: false,
  canonicalDocName: null,
  targetPath: null,
  referencedBy: [],
} satisfies DocumentListEntry;

const TEXT_FILE_ROW = {
  kind: 'document',
  docName: 'data/report.csv',
  docExt: '',
  title: 'report.csv',
  isSymlink: false,
  canonicalDocName: null,
  targetPath: null,
} satisfies DocumentListEntry;

const PAGE_NAMED_LIKE_A_FILE_ROW = {
  kind: 'document',
  docName: 'archive/notes.zip',
  docExt: '.md',
  title: 'A page named notes.zip',
  isSymlink: false,
  canonicalDocName: null,
  targetPath: null,
} satisfies DocumentListEntry;

function listEntries(rows: readonly DocumentListEntry[]): void {
  listBrainEntries.mockResolvedValue(listingOf(rows));
}

function announceFilesChanged(): void {
  for (const listener of filesChanged) listener(['files']);
}

function CloudPageEditor({
  markdown,
  onEditor,
}: {
  markdown: string;
  onEditor: (e: Editor) => void;
}) {
  const editor = useEditor({ extensions: editorExtensions(), immediatelyRender: true });
  useEffect(() => {
    if (!editor) return;
    setEditorDocName(editor, DOC_NAME);
    editor.commands.setContent(parseLikeCloud(markdown));
    onEditor(editor);
  }, [editor, markdown, onEditor]);
  return (
    <PageListProvider>
      <TooltipProvider>
        <EditorContent editor={editor} />
        {editor ? <FileBubbleButtons editor={editor} /> : null}
      </TooltipProvider>
    </PageListProvider>
  );
}

interface MountedPage {
  readonly editor: Editor;
  readonly root: HTMLElement;
}

async function mountCloudPage(
  markdown: string = MARKDOWN,
  { awaitListing = true }: { awaitListing?: boolean } = {},
): Promise<MountedPage> {
  let mounted: Editor | null = null;
  renderWithI18n(
    <CloudPageEditor
      markdown={markdown}
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  return await vi.waitFor(
    () => {
      const editor = mounted;
      const root = document.querySelector<HTMLElement>('.ProseMirror');
      if (editor === null || root === null) throw new Error('the editor has not mounted');
      if (root.querySelector('.ok-file-name') === null)
        throw new Error('the file has not rendered');
      if (awaitListing && getPageListCache()?.pages.has(DOC_NAME) !== true) {
        throw new Error('the page list has not loaded');
      }
      return { editor, root };
    },
    { timeout: 10_000 },
  );
}

function fileEmbed(editor: Editor): { node: PmNode; pos: number } {
  let found: { node: PmNode; pos: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'WikiEmbedFile') {
      found = { node, pos };
    }
  });
  if (found === null) throw new Error('the page has no WikiEmbedFile');
  return found;
}

function sizeLabel(root: HTMLElement): string | null {
  return root.querySelector('.ok-file-size')?.textContent ?? null;
}

interface StartedDownload {
  readonly href: string | null;
  readonly fileName: string | null;
}

async function downloadSelectedFile(editor: Editor): Promise<StartedDownload> {
  editor.commands.setNodeSelection(fileEmbed(editor).pos);
  let started: StartedDownload = { href: null, fileName: null };
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    started = { href: this.getAttribute('href'), fileName: this.getAttribute('download') };
  });
  try {
    await userEvent.click(await screen.findByRole('button', { name: 'Download file' }));
  } finally {
    click.mockRestore();
  }
  return started;
}

async function downloadHrefOfSelectedFile(editor: Editor): Promise<string | null> {
  return (await downloadSelectedFile(editor)).href;
}

async function downloadButtonOfSelectedFile(editor: Editor): Promise<HTMLElement> {
  editor.commands.setNodeSelection(fileEmbed(editor).pos);
  return await screen.findByRole('button', { name: 'Download file' });
}

let runnerUrl: string;

beforeEach(() => {
  runnerUrl = window.location.href;
  window.history.replaceState(null, '', '/projects/p1/');
  vi.stubGlobal('fetch', async () => new Response('not stubbed', { status: 404 }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', runnerUrl);
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  listBrainEntries.mockReset();
  filesChanged.clear();
});

describe('a bare-name file embed on a cloud page', () => {
  test('the stored embed is unresolved: its src is the bare target and it has no size', async () => {
    listEntries([PAGE_ROW, SPEC_ROW]);
    const { editor } = await mountCloudPage();
    const { node } = fileEmbed(editor);
    expect(node.attrs.props).toMatchObject({ src: 'spec.pdf', target: 'spec.pdf' });
    expect(node.attrs.props.size ?? null).toBeNull();
  });

  test('Download fetches the listed asset through the asset route', async () => {
    listEntries([PAGE_ROW, SPEC_ROW]);
    const { editor } = await mountCloudPage();
    await vi.waitFor(() => {
      expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf')).toBe(true);
    });

    expect(await downloadHrefOfSelectedFile(editor)).toBe(
      '/v1/brains/p1/assets/download?path=%2Fassets%2Fspec.pdf&disposition=attachment&filename=spec.pdf',
    );
  });

  test('Download offers the listed file under its own name', async () => {
    listEntries([PAGE_ROW, SPEC_ROW]);
    const { editor } = await mountCloudPage();
    await vi.waitFor(() => {
      expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf')).toBe(true);
    });

    expect((await downloadSelectedFile(editor)).fileName).toBe('spec.pdf');
  });

  test('Download offers the name the author gave the embed', async () => {
    listEntries([PAGE_ROW, SPEC_ROW]);
    const { editor } = await mountCloudPage('Before the file.\n\n![[spec.pdf|Quarterly spec]]\n');
    await vi.waitFor(() => {
      expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf')).toBe(true);
    });

    expect(await downloadSelectedFile(editor)).toEqual({
      href: '/v1/brains/p1/assets/download?path=%2Fassets%2Fspec.pdf&disposition=attachment&filename=Quarterly%20spec.pdf',
      fileName: 'Quarterly spec.pdf',
    });
  });

  test.each([
    ['Roadmap v1.2', 'Roadmap v1.2.pdf'],
    ['Roadmap v1.2.pdf', 'Roadmap v1.2.pdf'],
  ])(
    'Download keeps a dotted name the author gave, %s, and adds only the missing extension',
    async (alias, fileName) => {
      listEntries([PAGE_ROW, SPEC_ROW]);
      const { editor } = await mountCloudPage(`Before the file.\n\n![[spec.pdf|${alias}]]\n`);
      await vi.waitFor(() => {
        expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf')).toBe(true);
      });

      expect((await downloadSelectedFile(editor)).fileName).toBe(fileName);
    },
  );

  test('the file row shows the listed size, as a local brain shows it', async () => {
    listEntries([PAGE_ROW, SPEC_ROW]);
    const { root } = await mountCloudPage();

    await expect.poll(() => sizeLabel(root), { timeout: 5_000 }).toBe(sizeLabelALocalBrainStores());
  });

  test('a file the list does not have shows that it is not found and offers no download', async () => {
    listEntries([PAGE_ROW]);
    const { editor, root } = await mountCloudPage();

    expect(await screen.findByText('File not found')).toBeVisible();
    expect(root.querySelector('a.ok-file-attachment')).toBeNull();
    expect(await downloadButtonOfSelectedFile(editor)).toBeDisabled();
  });

  test('while the file list loads, the file shows it is loading and offers no download until the list finds it', async () => {
    const listing = Promise.withResolvers<BrainListing>();
    listBrainEntries.mockReturnValue(listing.promise);
    const { editor, root } = await mountCloudPage(MARKDOWN, { awaitListing: false });

    expect(await screen.findByRole('status', { name: 'Loading spec.pdf' })).toBeVisible();
    const download = await downloadButtonOfSelectedFile(editor);
    expect(download).toBeDisabled();

    listing.resolve(listingOf([PAGE_ROW, SPEC_ROW]));
    await vi.waitFor(() => expect(download).toBeEnabled(), { timeout: 5_000 });
    expect(screen.queryByRole('status', { name: 'Loading spec.pdf' })).toBeNull();
    expect(root.querySelector('a.ok-file-attachment')).not.toBeNull();
    expect(await downloadHrefOfSelectedFile(editor)).toBe(
      '/v1/brains/p1/assets/download?path=%2Fassets%2Fspec.pdf&disposition=attachment&filename=spec.pdf',
    );
  });

  test('a file name that only a page carries is not found, while a text file with that name is offered', async () => {
    listEntries([PAGE_ROW, TEXT_FILE_ROW, PAGE_NAMED_LIKE_A_FILE_ROW]);
    const { root } = await mountCloudPage('Data:\n\n![[report.csv]]\n\nNotes:\n\n![[notes.zip]]\n');
    const rowNamed = (name: string) =>
      [...root.querySelectorAll('.ok-file-name')].find((node) => node.textContent === name)
        ?.parentElement ?? null;

    await vi.waitFor(() =>
      expect(rowNamed('report.csv')?.matches('a.ok-file-attachment')).toBe(true),
    );
    expect(rowNamed('notes.zip')?.textContent).toContain('File not found');
  });

  test('a file list that fails to load does not mark the file as not found', async () => {
    const listing = Promise.withResolvers<BrainListing>();
    listBrainEntries.mockReturnValue(listing.promise);
    const { editor, root } = await mountCloudPage(MARKDOWN, { awaitListing: false });
    expect(await screen.findByRole('status', { name: 'Loading spec.pdf' })).toBeVisible();

    listing.reject(new Error('the listing failed'));
    await vi.waitFor(
      () => expect(screen.queryByRole('status', { name: 'Loading spec.pdf' })).toBeNull(),
      { timeout: 5_000 },
    );
    expect(screen.queryByText('File not found')).toBeNull();
    expect(root.querySelector('a.ok-file-attachment')).not.toBeNull();
    expect(await downloadButtonOfSelectedFile(editor)).toBeEnabled();
  });

  test('a file listed after the page renders gets its Download and size without being recreated', async () => {
    listEntries([PAGE_ROW]);
    const { editor, root } = await mountCloudPage();
    const before = fileEmbed(editor).node;
    expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf') ?? false).toBe(false);
    expect(sizeLabel(root)).toBeNull();

    listEntries([PAGE_ROW, SPEC_ROW]);
    announceFilesChanged();
    await vi.waitFor(
      () => {
        expect(getPageListCache()?.assetPaths?.has('assets/spec.pdf')).toBe(true);
      },
      { timeout: 5_000 },
    );

    expect(fileEmbed(editor).node).toBe(before);
    await expect.poll(() => sizeLabel(root), { timeout: 5_000 }).toBe(sizeLabelALocalBrainStores());
    expect(await downloadHrefOfSelectedFile(editor)).toBe(
      '/v1/brains/p1/assets/download?path=%2Fassets%2Fspec.pdf&disposition=attachment&filename=spec.pdf',
    );
  });
});

describe('a file uploaded into a page of a local brain', () => {
  test('stays offered while the file list catches up with it, not shown as not found', async () => {
    window.history.replaceState(null, '', '/');
    expect(isCloudBrain()).toBe(false);
    listEntries([PAGE_ROW, SPEC_ROW]);
    vi.stubGlobal('fetch', lifecycleCloud({ folder: 'notes' }).fetch);
    const { editor, root } = await mountCloudPage();

    await uploadAndInsert(
      new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
      editor,
      editor.state.doc.content.size,
    );

    const uploaded = await vi.waitFor(() => {
      const row = [...root.querySelectorAll('.ok-file-name')].find(
        (node) => node.textContent === 'report.pdf',
      )?.parentElement;
      if (row === undefined || row === null) throw new Error('the uploaded file has no row yet');
      return row;
    });
    expect(uploaded.textContent).not.toContain('File not found');
    expect(uploaded.matches('a.ok-file-attachment')).toBe(true);
    expect(getPageListCache()?.assetPaths?.has('notes/report.pdf') ?? false).toBe(false);
  });
});
