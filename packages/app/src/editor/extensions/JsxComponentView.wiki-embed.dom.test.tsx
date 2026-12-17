import { cleanup, render, waitFor } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));
vi.doMock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

const CAFE_NFD = 'media/Café.png';
const CAFE_NFC = 'media/Café.png';

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'R2Wiki',
        title: 'R2Wiki',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
      { kind: 'asset', path: 'media/photo.png' },
      { kind: 'asset', path: 'Assets/Mixed/pic.png' },
      { kind: 'asset', path: CAFE_NFD },
      { kind: 'asset', path: 'docs/archive.zip' },
      { kind: 'asset', path: 'a/b/twin.png' },
      { kind: 'asset', path: 'zz/twin.png' },
      {
        kind: 'document',
        documentPath: 'data/report.csv',
        docExt: '',
        title: 'report.csv',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
    ]),
  );
});

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetPageListCacheForTests();
});

function embedProps(componentName: string, target: string, src = target, documentPath = 'R2Wiki') {
  return {
    editor: {
      isEditable: true,
      isDestroyed: false,
      commands: { setNodeSelection: () => {} },
      state: { doc: { resolve: () => ({ depth: 0 }) }, selection: { from: 0, to: 0 } },
      on: () => {},
      off: () => {},
    },
    node: {
      type: { name: 'jsxComponent' },
      attrs: {
        componentName,
        kind: 'element',
        attributes: [],
        props: {
          src,
          alt: target,
          target,
          anchor: null,
          alias: null,
          sourceTarget: null,
          sourceAnchor: null,
          sourceAlias: null,
        },
        sourceRaw: '',
        sourceDirty: false,
      },
      content: { size: 0 },
      nodeSize: 2,
    },
    getPos: () => 5,
    selected: false,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: { documentPath } },
    view: {},
  } as unknown as NodeViewProps;
}

const { PageListProvider } = await import('@/components/PageListContext');
const { JsxComponentView } = await import('./JsxComponentView.tsx');

function renderEmbed(props: NodeViewProps) {
  return render(
    <PageListProvider>
      <JsxComponentView {...props} />
    </PageListProvider>,
  );
}

async function imageSrc(props: NodeViewProps): Promise<string | null> {
  const { container } = renderEmbed(props);
  let src: string | null = null;
  await waitFor(() => {
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    src = img?.getAttribute('src') ?? null;
    expect(src?.startsWith('/')).toBe(true);
  });
  return src;
}

describe('a block wiki embed the server left unresolved renders the file it resolves to', () => {
  test('a path-form image embed loads from the project root', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'media/photo.png'))).toBe(
      '/media/photo.png',
    );
  });

  test('a path-form image embed from a nested document still resolves from the project root', async () => {
    expect(
      await imageSrc(embedProps('WikiEmbedImage', 'media/photo.png', undefined, 'sub/deep/Rel')),
    ).toBe('/media/photo.png');
  });

  test('a path-form image embed matches folders by case and names by NFC, like the wiki link', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'assets/mixed/pic.png'))).toBe(
      '/Assets/Mixed/pic.png',
    );
    cleanup();
    expect(await imageSrc(embedProps('WikiEmbedImage', CAFE_NFC))).toBe(`/${CAFE_NFD}`);
  });

  test('a path-form file embed links to the file from the project root', async () => {
    const { container } = renderEmbed(embedProps('WikiEmbedFile', 'docs/archive.zip'));
    await waitFor(() => {
      expect(container.querySelector('a.ok-file-attachment')?.getAttribute('href')).toBe(
        '/docs/archive.zip',
      );
    });
  });

  test('an embed whose resolved source moved follows its bare target in the current catalog', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'photo.png', '/old/photo.png'))).toBe(
      '/media/photo.png',
    );
  });

  test('a valid explicit source keeps its identity when another duplicate is nearer', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'twin.png', '/a/b/twin.png'))).toBe(
      '/a/b/twin.png',
    );
  });

  test('an embed the server already resolved keeps its src', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'photo.png', '/media/photo.png'))).toBe(
      '/media/photo.png',
    );
  });
});

describe('a block wiki embed of a bare file name renders the file the server rule picks', () => {
  test('a unique file name loads that file', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'photo.png'))).toBe('/media/photo.png');
  });

  test('a shared file name loads the copy nearest to the source document', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'twin.png'))).toBe('/zz/twin.png');
    cleanup();
    expect(await imageSrc(embedProps('WikiEmbedImage', 'twin.png', undefined, 'a/Near'))).toBe(
      '/a/b/twin.png',
    );
  });

  test('a file name held by a text document links to that document', async () => {
    const { container } = renderEmbed(embedProps('WikiEmbedFile', 'report.csv'));
    await waitFor(() => {
      expect(container.querySelector('a.ok-file-attachment')?.getAttribute('href')).toBe(
        '/data/report.csv',
      );
    });
  });

  test('an NFC file name loads the NFD-named file', async () => {
    expect(await imageSrc(embedProps('WikiEmbedImage', 'Caf\u00e9.png'))).toBe(`/${CAFE_NFD}`);
  });
});
