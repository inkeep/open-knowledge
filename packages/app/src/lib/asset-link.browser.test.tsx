import { HocuspocusProvider } from '@hocuspocus/provider';
import type {
  CloudAssetStatusEntry,
  SaveFileRequest,
  SaveFileResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { versionedAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { asTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { defaultScheduler, notifyManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { AssetPreview } from '@/components/AssetPreview';
import { FileVersionPreview } from '@/components/FileVersionPreview';
import { collectionTreePathOf, fileEntryToTreePath } from '@/components/file-tree-adapter';
import { offlineUnavailableTreePaths } from '@/components/file-tree-offline';
import type { FileEntry } from '@/components/file-tree-utils';
import { PageHeader } from '@/components/PageHeader';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { Audio } from '@/editor/components/Audio';
import { File } from '@/editor/components/File';
import { BareImg } from '@/editor/components/Image';
import { Pdf } from '@/editor/components/Pdf';
import { Video } from '@/editor/components/Video';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { useLocalRenderFile } from '@/lib/local-render';
import { listOfflineAssets, saveOfflineAsset } from '@/lib/offline-assets';
import { assetIdOf, versionIdOf, writtenBy } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem, FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  type CloudMediaWindow,
  deadObjectLink,
  objectLink,
  onePagePdf,
  PIXEL_PNG,
  SHOWN_CLOUD_BRAIN,
  showCloudBrainInDesktopWindow,
  stubContentHost,
  wavBytes,
} from './cloud-media-window.test-helper';

const pageListing = vi.hoisted(() => ({
  current: null as PageList | null,
  listeners: new Set<() => void>(),
}));

vi.mock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    pageListing.listeners.add(listener);
    return () => {
      pageListing.listeners.delete(listener);
    };
  };
  return {
    ...actual,
    useOptionalPageList: () => {
      const provided = actual.useOptionalPageList();
      const listed = useSyncExternalStore(subscribe, () => pageListing.current);
      return listed ?? provided;
    },
  };
});

function listFiles(listing: PageList): void {
  pageListing.current = listing;
  onTestFinished(() => {
    pageListing.current = null;
  });
}

function relist(listing: PageList): void {
  act(() => {
    pageListing.current = listing;
    for (const listener of pageListing.listeners) listener();
  });
}

function shownBrainAddress(path: string): string {
  const { account, brainId } = SHOWN_CLOUD_BRAIN;
  return `${account.server}/v1/brains/${brainId}/assets/download?path=${encodeURIComponent(path)}`;
}

const providers: HocuspocusProvider[] = [];
const pixelBase64 = PIXEL_PNG.slice(PIXEL_PNG.indexOf(',') + 1);

afterEach(() => {
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
});

function pageWithCoverAndIcon(): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1/collab',
    name: `cloud-media-header-${providers.length}`,
  });
  providers.push(provider);
  provider.document.transact(() => {
    provider.document
      .getText('source')
      .insert(0, '---\ncover: /media/cover.png\nicon: /media/icon.png\n---\n\nBody\n');
  });
  return provider;
}

function element<T extends Element>(container: HTMLElement, selector: string): T {
  const found = container.querySelector<T>(selector);
  if (found === null) throw new Error(`nothing matches ${selector}`);
  return found;
}

async function viewerOpenedFrom(image: HTMLImageElement): Promise<HTMLElement> {
  await userEvent.click(image);
  const dialog = await waitFor(() => screen.getByRole('dialog'));
  await waitFor(() => {
    const shown = element<HTMLImageElement>(dialog, '[data-image-viewer-stage] img');
    expect(shown.currentSrc).toBe(image.currentSrc);
    expect(shown.complete && shown.naturalWidth > 0).toBe(true);
  });
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeVisible();
  return dialog;
}

async function imageShown(container: HTMLElement, selector: string): Promise<HTMLImageElement> {
  let image: HTMLImageElement | undefined;
  await waitFor(() => {
    image = element<HTMLImageElement>(container, selector);
    expect(image.complete && image.naturalWidth > 0).toBe(true);
  });
  return image ?? expect.unreachable('the image was found');
}

async function mediaShown(
  container: HTMLElement,
  tag: 'video' | 'audio',
): Promise<HTMLMediaElement> {
  let media: HTMLMediaElement | undefined;
  await waitFor(() => {
    media = element<HTMLMediaElement>(container, tag);
    expect(media.readyState).toBeGreaterThanOrEqual(HTMLMediaElement.HAVE_METADATA);
  });
  return media ?? expect.unreachable('the media element was found');
}

async function pdfShown(container: HTMLElement): Promise<void> {
  await waitFor(() => element(container, 'canvas.ok-pdf-page'), { timeout: 10_000 });
}

async function textShown(container: HTMLElement, text: string): Promise<void> {
  await waitFor(() => {
    const viewer = element(container, '[data-text-viewer-state="loaded"]');
    expect(viewer.textContent).toContain(text);
  });
}

describe('a Cloud brain in a desktop window loads its media from the link /v1 answers', () => {
  test('an image loads from its link', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    const view = renderWithI18n(<BareImg src="/notes/photo.png" alt="Photo" />);

    const image = await imageShown(view.container, 'img[alt="Photo"]');

    expect(image.getAttribute('src')).toBe(PIXEL_PNG);
    expect(window.linkReadsOf('notes/photo.png')).toBe(1);
  });

  test('an image that loads from its link offers Download in the image viewer', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    const view = renderWithI18n(<BareImg src="/notes/photo.png" alt="Photo" />);
    const image = await imageShown(view.container, 'img[alt="Photo"]');

    const viewer = await viewerOpenedFrom(image);

    expect(within(viewer).getByRole('button', { name: 'Download' })).toBeVisible();
  });

  test.each([
    {
      form: 'the path download route',
      route: `/v1/brains/${SHOWN_CLOUD_BRAIN.brainId}/assets/download`,
    },
    {
      form: 'the retired asset query route',
      route: `/brains/${SHOWN_CLOUD_BRAIN.brainId}/api/asset`,
    },
  ])(
    "an absolute address of $form under the shown brain loads from that file's link",
    async ({ route }) => {
      const window = showCloudBrainInDesktopWindow();
      window.answerLinks(() => PIXEL_PNG);
      const src = `${SHOWN_CLOUD_BRAIN.account.server}${route}?path=%2Fnotes%2Fphoto.png`;
      const view = renderWithI18n(<BareImg src={src} alt="Photo" />);

      const image = await imageShown(view.container, 'img[alt="Photo"]');

      expect(image.getAttribute('src')).toBe(PIXEL_PNG);
      expect(window.linkReadsOf('notes/photo.png')).toBe(1);
    },
  );

  test('an absolute address for a staged file shows its local copy', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.answerLinks(() => PIXEL_PNG);
    const bytes = Uint8Array.from(atob(pixelBase64), (byte) => byte.charCodeAt(0));
    const local = objectLink(bytes, 'image/png');
    desktop.local.renderLocally({
      prefix: 'ok-local-asset://0123456789abcdef0123456789abcdef/',
      files: [{ path: 'notes/photo.png', root: 'staging', url: local }],
    });
    const src = `${SHOWN_CLOUD_BRAIN.account.server}/v1/brains/${SHOWN_CLOUD_BRAIN.brainId}/assets/download?path=notes%2Fphoto.png`;
    const view = renderWithI18n(<BareImg src={src} alt="Staged photo" loading="eager" />);

    await waitFor(() => {
      const image = element<HTMLImageElement>(view.container, 'img[alt="Staged photo"]');
      expect(image.currentSrc).toBe(local);
      expect(image.complete && image.naturalWidth > 0).toBe(true);
    });
  });

  test('a video and its poster each load from their own link', async () => {
    const window = showCloudBrainInDesktopWindow();
    const clip = objectLink(wavBytes(), 'audio/wav');
    window.answerLinks((path) => (path === 'media/poster.png' ? PIXEL_PNG : clip));
    const view = renderWithI18n(<Video src="/media/clip.wav" poster="/media/poster.png" />);

    const video = await mediaShown(view.container, 'video');

    expect(video.getAttribute('src')).toBe(clip);
    expect(video.getAttribute('poster')).toBe(PIXEL_PNG);
    expect(window.linkReadsOf('media/clip.wav')).toBe(1);
    expect(window.linkReadsOf('media/poster.png')).toBe(1);
  });

  test('audio loads from its link', async () => {
    const window = showCloudBrainInDesktopWindow();
    const sound = objectLink(wavBytes(), 'audio/wav');
    window.answerLinks(() => sound);
    const view = renderWithI18n(<Audio src="/media/sound.wav" />);

    const audio = await mediaShown(view.container, 'audio');

    expect(audio.getAttribute('src')).toBe(sound);
  });

  test('a PDF opens from its link', async () => {
    const window = showCloudBrainInDesktopWindow();
    const host = stubContentHost();
    const pdf = host.link(onePagePdf(), 'application/pdf');
    window.answerLinks(() => pdf);
    const view = renderWithI18n(<Pdf src="/docs/brief.pdf" />);

    await pdfShown(view.container);

    expect(window.linkReadsOf('docs/brief.pdf')).toBe(1);
  });

  test("a file link's text preview reads the stored file through its link", async () => {
    const window = showCloudBrainInDesktopWindow();
    const host = stubContentHost();
    const text = host.link('field notes from the ridge', 'text/plain');
    window.answerLinks(() => text);
    const view = renderWithI18n(<AssetPreview assetPath="notes/ridge.txt" mediaKind="text" />);

    await textShown(view.container, 'field notes from the ridge');

    expect(window.linkReadsOf('notes/ridge.txt')).toBe(1);
  });

  test("a file link's image preview loads from its link", async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    const view = renderWithI18n(<AssetPreview assetPath="notes/photo.png" mediaKind="image" />);

    const image = await imageShown(view.container, 'img');

    expect(image.getAttribute('src')).toBe(PIXEL_PNG);
  });

  test("a page's cover and icon load from their links", async () => {
    const window = showCloudBrainInDesktopWindow();
    const cover = `${PIXEL_PNG}#cover`;
    const icon = `${PIXEL_PNG}#icon`;
    window.answerLinks((path) => (path === 'media/cover.png' ? cover : icon));
    const view = renderWithI18n(<PageHeader provider={pageWithCoverAndIcon()} />);

    const coverImage = await imageShown(view.container, '[data-testid="page-header-cover"] img');
    const iconImage = await imageShown(view.container, '[data-testid="page-header-icon"] img');

    expect(coverImage.getAttribute('src')).toBe(cover);
    expect(iconImage.getAttribute('src')).toBe(icon);
  });

  test("a file chip's address is its link", async () => {
    const window = showCloudBrainInDesktopWindow();
    const host = stubContentHost();
    const brief = host.link(onePagePdf(), 'application/pdf');
    window.answerLinks(() => brief);
    const view = renderWithI18n(<File src="/docs/brief.pdf" name="Brief" />);

    await waitFor(() =>
      expect(element(view.container, 'a.ok-file-attachment').getAttribute('href')).toBe(brief),
    );
  });

  test('saving a file chip offers the stored file name for an absolute address and a relative link alike', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.answerLinks(() => PIXEL_PNG);
    const saves: SaveFileRequest[] = [];
    const bridge = window.okDesktop ?? expect.unreachable('the stand-in installed a bridge');
    Object.assign(bridge.shell, {
      saveFile: async (request: SaveFileRequest): Promise<SaveFileResult> => {
        saves.push(request);
        return { status: 'cancelled' };
      },
    });
    const view = renderWithI18n(
      <>
        <File src="/docs/notes.txt" name="Relative notes" />
        <File src={shownBrainAddress('docs/notes.txt')} name="Absolute notes" />
      </>,
    );
    const chips = await waitFor(() => {
      const found = [...view.container.querySelectorAll<HTMLAnchorElement>('a.ok-file-attachment')];
      expect(found.map((chip) => chip.getAttribute('href'))).toEqual([PIXEL_PNG, PIXEL_PNG]);
      return found;
    });

    for (const chip of chips) await userEvent.click(chip);

    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves).toEqual([
      { name: 'notes.txt', source: { host: 'cloud', path: 'docs/notes.txt' } },
      { name: 'notes.txt', source: { host: 'cloud', path: 'docs/notes.txt' } },
    ]);
  });

  test('an absolute address and a relative link to one listed file share the read made at its listed version', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    listFiles(
      pageListDouble({
        assetPaths: new Set(['notes/photo.png']),
        assetVersions: new Map([['notes/photo.png', 'v-2026-02']]),
      }),
    );
    const view = renderWithI18n(
      <>
        <BareImg src="/notes/photo.png" alt="Relative" />
        <BareImg src={shownBrainAddress('notes/photo.png')} alt="Absolute" />
      </>,
    );

    const relative = await imageShown(view.container, 'img[alt="Relative"]');
    const absolute = await imageShown(view.container, 'img[alt="Absolute"]');
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(relative.getAttribute('src')).toBe(PIXEL_PNG);
    expect(absolute.getAttribute('src')).toBe(PIXEL_PNG);
    expect(window.linkReadsOf('notes/photo.png')).toBe(1);
  });

  test('every element showing one file shares one read of its link, with no credential sent', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    const view = renderWithI18n(
      <>
        <BareImg src="/notes/photo.png" alt="First" />
        <BareImg src="/notes/photo.png" alt="Second" />
      </>,
    );
    await imageShown(view.container, 'img[alt="First"]');
    await imageShown(view.container, 'img[alt="Second"]');

    view.rerender(<BareImg key="mounted-later" src="/notes/photo.png" alt="Third" />);
    await imageShown(view.container, 'img[alt="Third"]');
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(window.linkReadsOf('notes/photo.png')).toBe(1);
    const reads = window.linkReads();
    expect(reads).toHaveLength(1);
    for (const read of reads) {
      expect(read.credentials).toBe('omit');
      expect(read.headers.get('authorization')).toBeNull();
      expect(read.headers.get('cookie')).toBeNull();
    }
  });
});

interface HeldKind {
  readonly name: string;
  readonly path: string;
  readonly copy: () => string;
  readonly render: () => ReactElement;
  readonly shownFrom: (container: HTMLElement, url: string) => Promise<unknown>;
}

async function imageShownFrom(container: HTMLElement, selector: string, url: string) {
  await waitFor(() => {
    const image = element<HTMLImageElement>(container, selector);
    expect(image.currentSrc).toBe(url);
    expect(image.complete && image.naturalWidth > 0).toBe(true);
  });
}

async function mediaShownFrom(container: HTMLElement, tag: 'video' | 'audio', url: string) {
  await waitFor(() => {
    const media = element<HTMLMediaElement>(container, tag);
    expect(media.currentSrc).toBe(url);
    expect(media.readyState).toBeGreaterThanOrEqual(HTMLMediaElement.HAVE_METADATA);
  });
}

const pixelCopy = () =>
  objectLink(
    Uint8Array.from(atob(pixelBase64), (byte) => byte.charCodeAt(0)),
    'image/png',
  );

const HELD_KINDS: readonly HeldKind[] = [
  {
    name: "a file's image view",
    path: 'media/photo.png',
    copy: pixelCopy,
    render: () => <AssetPreview assetPath="media/photo.png" mediaKind="image" />,
    shownFrom: (container, url) => imageShownFrom(container, 'img', url),
  },
  {
    name: "a file's video view",
    path: 'media/clip.wav',
    copy: () => objectLink(wavBytes(), 'audio/wav'),
    render: () => <AssetPreview assetPath="media/clip.wav" mediaKind="video" />,
    shownFrom: (container, url) => mediaShownFrom(container, 'video', url),
  },
  {
    name: "a file's audio view",
    path: 'media/sound.wav',
    copy: () => objectLink(wavBytes(), 'audio/wav'),
    render: () => <AssetPreview assetPath="media/sound.wav" mediaKind="audio" />,
    shownFrom: (container, url) => mediaShownFrom(container, 'audio', url),
  },
  {
    name: "a file's PDF view",
    path: 'docs/brief.pdf',
    copy: () => objectLink(onePagePdf(), 'application/pdf'),
    render: () => <AssetPreview assetPath="docs/brief.pdf" mediaKind="pdf" />,
    shownFrom: async (container) => {
      await pdfShown(container);
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  },
  {
    name: "a page's cover",
    path: 'media/cover.png',
    copy: pixelCopy,
    render: () => <PageHeader provider={pageWithCoverAndIcon()} />,
    shownFrom: (container, url) =>
      imageShownFrom(container, '[data-testid="page-header-cover"] img', url),
  },
  {
    name: "a page's icon",
    path: 'media/icon.png',
    copy: pixelCopy,
    render: () => <PageHeader provider={pageWithCoverAndIcon()} />,
    shownFrom: (container, url) =>
      imageShownFrom(container, '[data-testid="page-header-icon"] img', url),
  },
];

function holdOnThisComputer(desktop: CloudMediaWindow, path: string, url: string): void {
  desktop.local.renderLocally({
    prefix: 'ok-local-asset://0123456789abcdef0123456789abcdef/',
    files: [{ path, root: 'folder', url }],
  });
}

describe.each(HELD_KINDS)('$name of a file this computer holds', (kind) => {
  test('shows the copy on this computer', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.answerLinks((path) => (path === kind.path ? deadObjectLink() : PIXEL_PNG));
    const copy = kind.copy();
    holdOnThisComputer(desktop, kind.path, copy);

    const view = renderWithI18n(kind.render());

    await kind.shownFrom(view.container, copy);
  });

  test('loads from its link when the copy on this computer does not load', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const linked = kind.copy();
    desktop.answerLinks((path) => (path === kind.path ? linked : PIXEL_PNG));
    holdOnThisComputer(desktop, kind.path, deadObjectLink());

    const view = renderWithI18n(kind.render());

    await kind.shownFrom(view.container, linked);
    expect(desktop.linkReadsOf(kind.path)).toBeGreaterThanOrEqual(1);
  });

  test('shows the copy on this computer over a working link, reading no link once the window knows its local files', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.answerLinks(() => kind.copy());
    const copy = kind.copy();
    holdOnThisComputer(desktop, kind.path, copy);
    const view = renderWithI18n(<HeldOnThisComputer path={kind.path} />);
    await waitFor(() =>
      expect(element(view.container, '[data-held]').getAttribute('data-held')).toBe('yes'),
    );

    view.rerender(
      <>
        <HeldOnThisComputer path={kind.path} />
        {kind.render()}
      </>,
    );

    await kind.shownFrom(view.container, copy);
    expect(desktop.linkReadsOf(kind.path)).toBe(0);
  });
});

function HeldOnThisComputer({ path }: { path: string }) {
  return <span data-held={useLocalRenderFile(path) === undefined ? 'no' : 'yes'} />;
}

interface VersionedHeldKind {
  readonly name: string;
  readonly path: string;
  readonly mount: () => () => ReactElement;
  readonly selector: string;
}

const VERSIONED_HELD_KINDS: readonly VersionedHeldKind[] = [
  {
    name: "a file's image view",
    path: 'media/photo.png',
    mount: () => () => <AssetPreview assetPath="media/photo.png" mediaKind="image" />,
    selector: 'img',
  },
  {
    name: "a page's cover",
    path: 'media/cover.png',
    mount: () => {
      const provider = pageWithCoverAndIcon();
      return () => <PageHeader provider={provider} />;
    },
    selector: '[data-testid="page-header-cover"] img',
  },
];

function listedAt(path: string, version: string): PageList {
  return pageListDouble({
    assetPaths: new Set([path]),
    assetVersions: new Map([[path, version]]),
  });
}

describe.each(VERSIONED_HELD_KINDS)('$name of a held file whose listed version changes', (kind) => {
  test('loads the new version from this computer', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.answerLinks(() => deadObjectLink());
    const held = new URL('/app-icon-192.png', window.location.origin).href;
    holdOnThisComputer(desktop, kind.path, held);
    listFiles(listedAt(kind.path, 'v-1'));
    const render = kind.mount();
    const view = renderWithI18n(render());
    await imageShownFrom(view.container, kind.selector, versionedAssetHref(held, 'v-1'));

    relist(listedAt(kind.path, 'v-2'));

    await imageShownFrom(view.container, kind.selector, versionedAssetHref(held, 'v-2'));
  });

  test('loads the new version from its link when this computer refuses its copy at that version', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const linkAt = (read: number) => `${PIXEL_PNG}#read-${read}`;
    desktop.answerLinks((_path, read) => linkAt(read));
    holdOnThisComputer(
      desktop,
      kind.path,
      new URL('/no-held-copy.png', window.location.origin).href,
    );
    listFiles(listedAt(kind.path, 'v-1'));
    const render = kind.mount();
    const view = renderWithI18n(render());
    await imageShownFrom(view.container, kind.selector, linkAt(1));

    relist(listedAt(kind.path, 'v-2'));

    await imageShownFrom(view.container, kind.selector, linkAt(2));
  });
});

describe('an embed linked by an absolute address whose upload has not finished', () => {
  test.each([
    ['an image', 'notes/photo.png', (src: string) => <BareImg src={src} alt="Photo" />],
    ['a video', 'media/clip.mp4', (src: string) => <Video src={src} />],
    ['audio', 'media/sound.wav', (src: string) => <Audio src={src} />],
    ['a PDF', 'docs/brief.pdf', (src: string) => <Pdf src={src} />],
    ['a file', 'docs/notes.txt', (src: string) => <File src={src} name="Notes" />],
  ] as const)('names its file in the upload status of %s', async (_kind, path, embed) => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks(() => PIXEL_PNG);
    const waiting: CloudAssetStatusEntry = {
      kind: 'status',
      relPath: path,
      status: { kind: 'waiting-for-connection' },
    };
    window.local.seed([waiting]);
    const fileName = path.slice(path.lastIndexOf('/') + 1);

    renderWithI18n(embed(shownBrainAddress(path)));

    const status = await screen.findByRole('status', {
      name: `${fileName}, Waiting to upload`,
    });
    expect(status.getAttribute('data-upload-state')).toBe('waiting-for-connection');
  });
});

test.each([
  { form: 'the path download route', route: '/v1/brains/{brainId}/assets/download' },
  { form: 'the retired asset query route', route: '/brains/{brainId}/api/asset' },
])(
  'a Cloud image with an absolute file address of $form loads from the path download route on the web',
  async ({ route }) => {
    const server = parseCloudServer(location.origin) ?? expect.unreachable('the server parses');
    const brain = { ...SHOWN_CLOUD_BRAIN, account: { ...SHOWN_CLOUD_BRAIN.account, server } };
    enterBrain({ brain, name: 'Field notes' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    onTestFinished(() => commands.stopServingPathBytes());
    const pathname = `/v1/brains/${brain.brainId}/assets/download`;
    await commands.servePathBytes({
      pathname,
      contentType: 'image/png',
      body: { base64: pixelBase64 },
    });
    const src = `${server}${route.replace('{brainId}', brain.brainId)}?path=notes%2Fphoto.png`;
    const view = renderWithI18n(<BareImg src={src} alt="Web photo" loading="eager" />);

    const image = await waitFor(() => {
      const shown = element<HTMLImageElement>(view.container, 'img[alt="Web photo"]');
      expect(shown.currentSrc).toBe(`${server}${pathname}?path=notes%2Fphoto.png`);
      return shown;
    });
    await image.decode();
    expect(image.naturalWidth).toBeGreaterThan(0);
  },
);

describe("an image's srcset in a desktop window on a Cloud brain", () => {
  const small = `${PIXEL_PNG}#small`;
  const large = `${PIXEL_PNG}#large`;

  function photo(srcset: string) {
    return renderWithI18n(
      <BareImg src="/media/small.png" alt="Photo" srcset={srcset} sizes="4000px" />,
    );
  }

  async function shownFrom(container: HTMLElement, link: string): Promise<HTMLImageElement> {
    let image: HTMLImageElement | undefined;
    await waitFor(() => {
      image = element<HTMLImageElement>(container, 'img[alt="Photo"]');
      expect(image.currentSrc).toBe(link);
      expect(image.complete && image.naturalWidth > 0).toBe(true);
    });
    return image ?? expect.unreachable('the image was found');
  }

  test('loads each file in the brain from its own link', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/large.png' ? large : small));
    const view = photo('/media/small.png 100w, /media/large.png 4000w');

    const image = await shownFrom(view.container, large);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w, ${large} 4000w`);
    expect(window.linkReadsOf('media/small.png')).toBe(1);
    expect(window.linkReadsOf('media/large.png')).toBe(1);
  });

  test('keeps an address outside the brain as written', async () => {
    const window = showCloudBrainInDesktopWindow();
    const elsewhere = `${PIXEL_PNG}#elsewhere`;
    window.answerLinks(() => small);
    const view = photo(`/media/small.png 100w, ${elsewhere} 4000w`);

    const image = await shownFrom(view.container, elsewhere);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w, ${elsewhere} 4000w`);
    expect(window.linkReads()).toHaveLength(1);
  });

  test('links a candidate in the shown brain and keeps other absolute addresses as written', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/large.png' ? large : small));
    const { account, brainId } = SHOWN_CLOUD_BRAIN;
    const shownBrain = `${account.server}/v1/brains/${brainId}/assets/download?path=media%2Flarge.png`;
    const otherSite = `https://other.example/v1/brains/${brainId}/assets/download?path=media%2Fsite.png`;
    const otherBrain = `${account.server}/v1/brains/12345678-1234-4234-8234-123456789012/assets/download?path=media%2Fbrain.png`;
    const view = photo(`${otherSite} 1w, ${otherBrain} 2w, ${shownBrain} 4000w`);

    const image = await shownFrom(view.container, large);

    expect(image.getAttribute('srcset')).toBe(`${otherSite} 1w, ${otherBrain} 2w, ${large} 4000w`);
    expect(
      window
        .linkReads()
        .map(({ url }) => url.searchParams.get('path'))
        .sort(),
    ).toEqual(['media/large.png', 'media/small.png']);
  });

  test('reads the link of a file whose link has expired again once, and shows it', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path, read) =>
      path !== 'media/large.png' ? small : read === 1 ? deadObjectLink() : large,
    );
    const view = photo('/media/small.png 100w, /media/large.png 4000w');

    await shownFrom(view.container, large);

    expect(window.linkReadsOf('media/large.png')).toBe(2);
    expect(window.linkReadsOf('media/small.png')).toBe(1);
  });

  test('leaves out a file whose link fails again, and shows the rest', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/large.png' ? deadObjectLink() : small));
    const view = photo('/media/small.png 100w, /media/large.png 4000w');

    const image = await shownFrom(view.container, small);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w`);
    expect(window.linkReadsOf('media/large.png')).toBe(2);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  });

  test('leaves out a file the brain gives no link for, and shows the rest', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : small));
    const view = photo('/media/small.png 100w, /media/gone.png 4000w');

    const image = await shownFrom(view.container, small);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w`);
  });

  test("shows the rest of the list when Src's own file fails again, rather than Retry", async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/large.png' ? deadObjectLink() : small));
    const view = renderWithI18n(
      <BareImg
        src="/media/large.png"
        alt="Photo"
        srcset="/media/small.png 100w, /media/large.png 4000w"
        sizes="4000px"
      />,
    );

    const image = await shownFrom(view.container, small);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w`);
    expect(window.linkReadsOf('media/large.png')).toBe(2);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  });

  test('shows the rest of the list when the brain gives no link for Src, rather than Retry', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : small));
    const view = renderWithI18n(
      <BareImg
        src="/media/gone.png"
        alt="Photo"
        srcset="/media/small.png 100w, /media/gone.png 4000w"
        sizes="4000px"
      />,
    );

    const image = await shownFrom(view.container, small);

    expect(image.getAttribute('srcset')).toBe(`${small} 100w`);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  });

  function goneSrc(srcset: string) {
    return renderWithI18n(
      <BareImg src="/media/gone.png" alt="Photo" srcset={srcset} sizes="4000px" />,
    );
  }

  function gapsInLoading(): () => number {
    let gaps = 0;
    const check = () => {
      const image = document.querySelector<HTMLImageElement>('img[alt="Photo"]');
      const shown = image !== null && !image.hidden && image.complete && image.naturalWidth > 0;
      if (!shown && document.querySelector('[role="status"]') === null) gaps++;
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    onTestFinished(() => observer.disconnect());
    return () => {
      if (observer.takeRecords().length > 0) check();
      return gaps;
    };
  }

  function failedLoads(): readonly string[] {
    const failed: string[] = [];
    const record = (event: Event) => {
      if (event.target instanceof HTMLImageElement) failed.push(event.target.currentSrc);
    };
    document.addEventListener('error', record, true);
    onTestFinished(() => document.removeEventListener('error', record, true));
    return failed;
  }

  async function recoveringLink(): Promise<{ link: string; recover: () => Promise<void> }> {
    const pathname = `/srcset-fallback/${crypto.randomUUID()}.png`;
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname,
      contentType: 'text/plain',
      body: 'unavailable',
      status: 503,
    });
    return {
      link: new URL(pathname, location.origin).href,
      recover: () =>
        commands.servePathBytes({
          pathname,
          contentType: 'image/png',
          body: { base64: pixelBase64 },
        }),
    };
  }

  test('shows the rest of the list when the listing leaves Src out', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : small));
    listFiles(pageListDouble({ assetPaths: new Set(['media/small.png']) }));
    const gaps = gapsInLoading();
    const view = goneSrc('/media/small.png 100w, /media/gone.png 4000w');

    const image = await shownFrom(view.container, small);

    expect(gaps()).toBe(0);
    expect(image.hidden).toBe(false);
    expect(
      element(view.container, '[data-testid="image-slot"]').dataset.imageError,
    ).toBeUndefined();
    expect(screen.queryByText('Image not found')).toBeNull();
  });

  test('keeps loading, rather than offering Retry, while the rest of the list is read again', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path, read) =>
      path === 'media/gone.png' ? null : read === 1 ? deadObjectLink() : small,
    );
    const gaps = gapsInLoading();
    const view = goneSrc('/media/small.png 100w');

    await shownFrom(view.container, small);

    expect(window.linkReadsOf('media/small.png')).toBe(2);
    expect(gaps()).toBe(0);
  });

  test('leaves out an address outside the brain that fails to load, and shows the rest', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : small));
    const gaps = gapsInLoading();
    const failed = failedLoads();
    const view = goneSrc('/media/small.png 100w, data:image/png,café 4000w');

    const image = await shownFrom(view.container, small);

    expect(failed).toContain('data:image/png,caf%C3%A9');
    expect(image.getAttribute('srcset')).toBe(`${small} 100w`);
    expect(gaps()).toBe(0);
  });

  test('tries a failed address outside the brain again once the request settings change', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : small));
    const { link: elsewhere, recover } = await recoveringLink();
    const photoWith = (referrerpolicy: 'no-referrer' | 'origin') => (
      <BareImg
        src="/media/gone.png"
        alt="Photo"
        srcset={`/media/small.png 100w, ${elsewhere} 4000w`}
        sizes="4000px"
        referrerpolicy={referrerpolicy}
      />
    );
    const view = renderWithI18n(photoWith('no-referrer'));
    await shownFrom(view.container, small);
    await recover();

    view.rerender(photoWith('origin'));

    await shownFrom(view.container, elsewhere);
  });

  test('offers Retry once no file in the list loads, and loads it again on Retry at the same address', async () => {
    const window = showCloudBrainInDesktopWindow();
    const { link, recover } = await recoveringLink();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : link));
    const view = goneSrc('/media/small.png 100w');
    await mediaUnavailable(view.container);
    expect(window.linkReadsOf('media/small.png')).toBe(2);
    await recover();

    await userEvent.click(retryButton(view.container));

    await shownFrom(view.container, link);
    expect(window.linkReadsOf('media/small.png')).toBe(3);
  });

  test('keeps loading, rather than showing Image not found, while Retry reads Src again', async () => {
    const window = showCloudBrainInDesktopWindow();
    const { link, recover } = await recoveringLink();
    window.answerLinks((path) => (path === 'media/gone.png' ? null : link));
    listFiles(pageListDouble({ assetPaths: new Set(['media/small.png']) }));
    const view = goneSrc('/media/small.png 100w');
    await mediaUnavailable(view.container);
    await recover();
    const gaps = gapsInLoading();

    await userEvent.click(retryButton(view.container));

    await shownFrom(view.container, link);
    expect(gaps()).toBe(0);
  });
});

describe('a linked version preview whose version cannot be read', () => {
  function renderVersion(onUnreadable: () => void) {
    return renderWithI18n(
      <FileVersionPreview
        path="media/plan.png"
        assetId={assetIdOf('media/plan.png')}
        entry={STORED_VERSION}
        current={false}
        restoreOutcome={null}
        onRestore={() => {}}
        onClose={() => {}}
        onUnreadable={onUnreadable}
        failureId="version-failure"
      />,
    );
  }

  async function noLongerReadable(container: HTMLElement): Promise<void> {
    await waitFor(() =>
      expect(element(container, '[data-testid="file-version-unreadable"]').textContent).toBe(
        'No longer readable',
      ),
    );
    expect(container.querySelector('[data-testid="file-version-restore"]')).toBeNull();
    expect(container.querySelector('[data-testid="file-version-download"]')).toBeNull();
  }

  test('shows No longer readable, offers neither Restore nor Download, and reports it once when its stored bytes are gone', async () => {
    const window = showCloudBrainInDesktopWindow();
    const host = stubContentHost();
    window.answerLinks(() => host.goneLink());
    const onUnreadable = vi.fn();
    const view = renderVersion(onUnreadable);

    await noLongerReadable(view.container);

    expect(window.linkReadsOf(`media/plan.png@${STORED_VERSION.version}`)).toBeGreaterThan(0);
    expect(onUnreadable).toHaveBeenCalledTimes(1);
  });

  test('shows No longer readable, offers neither Restore nor Download, and reports it once when its link read is refused', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.refuseVersionReads();
    const onUnreadable = vi.fn();
    const view = renderVersion(onUnreadable);

    await noLongerReadable(view.container);

    expect(onUnreadable).toHaveBeenCalledTimes(1);
  });
});

interface LinkedKind {
  readonly name: string;
  readonly path: string;
  readonly render: () => ReactElement;
  readonly links: (window: CloudMediaWindow) => {
    readonly expired: () => string;
    readonly good: () => string;
  };
  readonly shown: (container: HTMLElement) => Promise<unknown>;
  readonly failedWithRetry: (container: HTMLElement, signal: AbortSignal) => Promise<unknown>;
}

const MEDIA_UNAVAILABLE_MESSAGE = "Couldn't load this media.";

async function mediaUnavailable(container: HTMLElement): Promise<void> {
  await waitFor(() =>
    expect(element(container, '[role="alert"]').textContent).toContain(MEDIA_UNAVAILABLE_MESSAGE),
  );
}

async function pdfFailedWithRetry(container: HTMLElement, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(checkViewer);
    const abort = () => {
      observer.disconnect();
      reject(new Error('The PDF viewer was not replaced', { cause: signal.reason }));
    };

    function checkViewer() {
      if (container.querySelector('.ok-pdf') !== null) return;
      observer.disconnect();
      signal.removeEventListener('abort', abort);
      resolve();
    }

    signal.addEventListener('abort', abort, { once: true });
    observer.observe(container, { childList: true, subtree: true });
    checkViewer();
  });
  const alert = element<HTMLElement>(container, '[role="alert"]');
  expect(alert.textContent).toContain(MEDIA_UNAVAILABLE_MESSAGE);
  expect(retryButton(alert)).toBeVisible();
}

const STORED_VERSION = {
  brainId: FIXTURE_BRAIN_ID,
  assetId: assetIdOf('media/plan.png'),
  version: versionIdOf('v-2026-01'),
  name: 'plan.png',
  etag: '"v-2026-01"',
  size: 1,
  contentType: 'image/png',
  assetClass: 'png',
  source: 'upload',
  ...writtenBy('acct-ada', 'Ada'),
  createdAt: new Date(0).toISOString(),
  current: false,
  restoredFrom: null,
} as const;

const KINDS: readonly LinkedKind[] = [
  {
    name: 'a version preview',
    path: `media/plan.png@${STORED_VERSION.version}`,
    render: () => (
      <FileVersionPreview
        path="media/plan.png"
        assetId={assetIdOf('media/plan.png')}
        entry={STORED_VERSION}
        current={false}
        restoreOutcome={null}
        onRestore={null}
        onClose={() => {}}
        onUnreadable={() => {}}
        failureId="version-failure"
      />
    ),
    links: () => ({ expired: deadObjectLink, good: () => PIXEL_PNG }),
    shown: (container) => imageShown(container, '[data-file-version-preview] img'),
    failedWithRetry: async (container) => {
      await waitFor(() => retryButton(container));
    },
  },
  {
    name: 'an image',
    path: 'notes/photo.png',
    render: () => <BareImg src="/notes/photo.png" alt="Photo" />,
    links: () => ({ expired: deadObjectLink, good: () => PIXEL_PNG }),
    shown: (container) => imageShown(container, 'img[alt="Photo"]'),
    failedWithRetry: mediaUnavailable,
  },
  {
    name: "a page's cover",
    path: 'media/cover.png',
    render: () => <PageHeader provider={pageWithCoverAndIcon()} />,
    links: () => ({ expired: deadObjectLink, good: () => PIXEL_PNG }),
    shown: (container) => imageShown(container, '[data-testid="page-header-cover"] img'),
    failedWithRetry: mediaUnavailable,
  },
  {
    name: 'a video',
    path: 'media/clip.wav',
    render: () => <Video src="/media/clip.wav" />,
    links: () => ({ expired: deadObjectLink, good: () => objectLink(wavBytes(), 'audio/wav') }),
    shown: (container) => mediaShown(container, 'video'),
    failedWithRetry: mediaUnavailable,
  },
  {
    name: 'a PDF',
    path: 'docs/brief.pdf',
    render: () => <Pdf src="/docs/brief.pdf" />,
    links: () => {
      const host = stubContentHost();
      return {
        expired: () => host.expiredLink(),
        good: () => host.link(onePagePdf(), 'application/pdf'),
      };
    },
    shown: pdfShown,
    failedWithRetry: pdfFailedWithRetry,
  },
  {
    name: "a file link's text preview",
    path: 'notes/ridge.txt',
    render: () => <AssetPreview assetPath="notes/ridge.txt" mediaKind="text" />,
    links: () => {
      const host = stubContentHost();
      return {
        expired: () => host.expiredLink(),
        good: () => host.link('field notes from the ridge', 'text/plain'),
      };
    },
    shown: (container) => textShown(container, 'field notes from the ridge'),
    failedWithRetry: async (container) => {
      await waitFor(() => {
        const pane = element(container, '[data-text-viewer-state="error"]');
        expect([...pane.querySelectorAll('button')].map((button) => button.textContent)).toContain(
          'Retry',
        );
      });
    },
  },
];

function answerWith(window: CloudMediaWindow, kind: LinkedKind, failures: number): void {
  const links = kind.links(window);
  window.answerLinks((path, read) =>
    path === kind.path && read <= failures ? links.expired() : links.good(),
  );
}

function retryButton(container: HTMLElement): HTMLElement {
  const buttons = [...container.querySelectorAll('button')].filter(
    (button) => button.textContent === 'Retry',
  );
  if (buttons.length !== 1) throw new Error(`expected one Retry button, found ${buttons.length}`);
  return buttons[0] ?? expect.unreachable('one Retry button');
}

describe.each(KINDS)('$name whose link has expired', (kind) => {
  test('reads its link again once and shows', async () => {
    const window = showCloudBrainInDesktopWindow();
    answerWith(window, kind, 1);
    const view = renderWithI18n(kind.render());

    await kind.shown(view.container);

    expect(window.linkReadsOf(kind.path)).toBe(2);
  });

  test('shows as failed with Retry when the link read again fails too', async ({ signal }) => {
    const window = showCloudBrainInDesktopWindow();
    answerWith(window, kind, 2);
    const view = renderWithI18n(kind.render());

    await kind.failedWithRetry(view.container, signal);

    expect(window.linkReadsOf(kind.path)).toBe(2);
  });

  test('reads its link again on Retry and shows', async ({ signal }) => {
    const window = showCloudBrainInDesktopWindow();
    answerWith(window, kind, 2);
    const view = renderWithI18n(kind.render());
    await kind.failedWithRetry(view.container, signal);

    await userEvent.click(retryButton(view.container));

    await kind.shown(view.container);
    expect(window.linkReadsOf(kind.path)).toBe(3);
  });
});

type MemberAnswer = (endpoint: LocalEndpointStandIn, path: string) => AssetItem | Response;

const LINK_LIFETIME_MS = 15 * 60_000;
const WITHIN_A_MINUTE_OF_EXPIRY_MS = 30_000;

function linkAnswer(
  link: string,
  { etag, type, expiresInMs }: { etag: string; type: string; expiresInMs: number },
): MemberAnswer {
  return (_endpoint, path) =>
    assetItem(path, {
      id: assetIdOf(path),
      contentType: type,
      size: 1,
      etag,
      link,
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    });
}

const cloudUnreachable: MemberAnswer = (endpoint) => endpoint.stateAnswer('cloud_unreachable');

function cloudRefusal(code: 'NOT_FOUND' | 'FORBIDDEN'): MemberAnswer {
  return () => {
    const envelope = publicApiErrorEnvelope(code, 'The Cloud refused the read.');
    return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
  };
}

function answerMemberReadsInTurn(
  desktop: CloudMediaWindow,
  answers: readonly MemberAnswer[],
): void {
  let reads = 0;
  desktop.endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    const answer =
      answers[Math.min(reads, answers.length - 1)] ?? expect.unreachable('a read is answered');
    reads += 1;
    return answer(desktop.endpoint, path);
  });
}

function memberReadsOf(desktop: CloudMediaWindow, path: string): number {
  return desktop.linkReads().filter(({ url }) => url.searchParams.get('path') === path).length;
}

function linkRead() {
  return (
    queryClient
      .getQueryCache()
      .getAll()
      .find((query) => query.meta?.diagnostic === 'asset-link') ??
    expect.unreachable('the view reads its link')
  );
}

function transportKind(error: Error | null): string | null {
  const failure = classifyPublicApiError(error);
  return failure.source === 'transport' ? failure.kind : null;
}

async function backOnlineWithNoReadLeftWaiting(): Promise<void> {
  await queryClient.cancelQueries();
  onlineManager.setOnline(true);
}

function offlineFromNowOn(): void {
  onTestFinished(backOnlineWithNoReadLeftWaiting);
  onlineManager.setOnline(false);
}

function offlineOnceALinkReadSchedulesItsRetry(): void {
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'failed' &&
      event.query.meta?.diagnostic === 'asset-link'
    )
      onlineManager.setOnline(false);
  });
  onTestFinished(async () => {
    stop();
    await backOnlineWithNoReadLeftWaiting();
  });
}

function retriesWithoutBackoff(): void {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
}

function queryUpdatesRenderInMicrotasks(): void {
  notifyManager.setScheduler(queueMicrotask);
  onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
}

const pixelBytes = () => Uint8Array.from(atob(pixelBase64), (byte) => byte.charCodeAt(0));

async function savedOnThisComputer(path: string, version: string): Promise<void> {
  setBrowserBrainId(SHOWN_CLOUD_BRAIN.brainId);
  bindBrowserBrainPrincipal({
    id: SHOWN_CLOUD_BRAIN.account.accountId,
    displayName: 'Ada',
    displayEmail: '',
    display_name: 'Ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  expect(await saveOfflineAsset({ viewKind: 'image', path, version, size: 1 })).toBe('cached');
}

async function savedCopyShown(
  container: HTMLElement,
  saved: Uint8Array,
  selector = 'img[alt="Photo"]',
): Promise<void> {
  const image = await waitFor(() => {
    const shown = element<HTMLImageElement>(container, selector);
    expect(shown.currentSrc).toMatch(/^blob:/);
    expect(shown.complete && shown.naturalWidth > 0).toBe(true);
    return shown;
  });
  const bytes = new Uint8Array(await (await fetch(image.currentSrc)).arrayBuffer());
  expect(bytes).toEqual(saved);
  expect(container.querySelector('[role="alert"]')).toBeNull();
}

async function filesRowOffersOffline(path: string, version: string): Promise<boolean> {
  const assetRow = (rowPath: string): FileEntry => ({
    kind: 'asset',
    path: rowPath,
    assetExt: 'png',
    mediaKind: 'image',
    size: 1,
    modified: '2026-11-16T00:00:00.000Z',
  });
  const row = assetRow(path);
  const neverSaved = assetRow(`${path}.never-saved.png`);
  const unavailable = offlineUnavailableTreePaths(
    [row, neverSaved],
    { docs: new Set(), files: await listOfflineAssets() },
    new Set(),
    pageListDouble({
      assetVersions: new Map([
        [row.path, version],
        [neverSaved.path, version],
      ]),
    }),
    collectionTreePathOf([row, neverSaved]),
  );
  return (
    unavailable.has(fileEntryToTreePath(neverSaved)) && !unavailable.has(fileEntryToTreePath(row))
  );
}

describe('a member view in a Cloud desktop window whose link read goes unanswered', () => {
  test('a video that has loaded keeps playing from its link when a second view reads the shared link again and the Cloud cannot be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const clip = objectLink(wavBytes(), 'audio/wav');
    answerMemberReadsInTurn(desktop, [
      linkAnswer(clip, {
        etag: '"media/clip.wav"',
        type: 'audio/wav',
        expiresInMs: WITHIN_A_MINUTE_OF_EXPIRY_MS,
      }),
      cloudUnreachable,
    ]);
    const first = renderWithI18n(<Video src="/media/clip.wav" />);
    const video = await waitFor(() => {
      const shown = element<HTMLVideoElement>(first.container, 'video');
      expect(shown.currentSrc).toBe(clip);
      expect(shown.readyState).toBeGreaterThanOrEqual(HTMLMediaElement.HAVE_CURRENT_DATA);
      return shown;
    });
    offlineFromNowOn();
    queryUpdatesRenderInMicrotasks();

    renderWithI18n(<Video src="/media/clip.wav" />);

    await waitFor(() => expect(linkRead().state.status).toBe('error'));
    expect(memberReadsOf(desktop, 'media/clip.wav')).toBe(2);
    expect(linkRead().state.fetchStatus).toBe('idle');
    expect(transportKind(linkRead().state.error)).toBe('network');
    expect(first.container.querySelector('[role="alert"]')).toBeNull();
    expect(first.container.querySelector('video')).toBe(video);
    expect(video.currentSrc).toBe(clip);
  });

  test('a page image whose link stopped loading shows its saved copy while the read of a new link waits offline after the Cloud could not be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/reread.png';
    const version = '"media/reread.png@v-1"';
    const saved = pixelBytes();
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(saved, 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      linkAnswer(deadObjectLink(), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    listFiles(listedAt(path, version));
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<BareImg src={`/${path}`} alt="Photo" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(memberReadsOf(desktop, path)).toBe(3);
    expect(linkRead().state.status).toBe('success');
    expect(linkRead().state.data).toBeDefined();
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await savedCopyShown(view.container, saved);
  });

  test('a page image whose first read of its link waits offline after the Cloud could not be reached shows its saved copy', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/unanswered.png';
    const version = '"media/unanswered.png@v-1"';
    const saved = pixelBytes();
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(saved, 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    listFiles(listedAt(path, version));
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<BareImg src={`/${path}`} alt="Photo" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(memberReadsOf(desktop, path)).toBe(2);
    expect(linkRead().state.status).toBe('pending');
    expect(linkRead().state.data).toBeUndefined();
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await savedCopyShown(view.container, saved);
  });

  test('a page image showing its saved copy while the first read of its link waits offline opens in the image viewer without offering Download', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/viewer-unanswered.png';
    const version = '"media/viewer-unanswered.png@v-1"';
    const saved = pixelBytes();
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(saved, 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    listFiles(listedAt(path, version));
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();
    const view = renderWithI18n(<BareImg src={`/${path}`} alt="Photo" />);
    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    await savedCopyShown(view.container, saved);

    const viewer = await viewerOpenedFrom(element(view.container, 'img[alt="Photo"]'));

    expect(within(viewer).queryByRole('button', { name: 'Download' })).toBeNull();
  });

  test('a file image view opened from a Files row offered offline shows its saved copy when the first read of its link waits offline after the Cloud could not be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/row-unanswered.png';
    const version = '"media/row-unanswered.png@v-1"';
    const saved = pixelBytes();
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(saved, 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    listFiles(listedAt(path, version));
    expect(await filesRowOffersOffline(path, version)).toBe(true);
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<AssetPreview assetPath={path} mediaKind="image" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(memberReadsOf(desktop, path)).toBe(2);
    expect(linkRead().state.status).toBe('pending');
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await savedCopyShown(view.container, saved, 'img[alt="row-unanswered.png"]');
    expect(
      [...view.container.querySelectorAll('button')].map(({ textContent }) => textContent),
    ).not.toContain('Retry');
  });

  test('a page image whose link names its listed file in other letter case shows the saved copy of that listed file when the first read of its link waits offline after the Cloud could not be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const listedPath = 'media/chart.png';
    const authoredPath = 'media/CHART.PNG';
    const version = '"media/chart.png@v-1"';
    const saved = pixelBytes();
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(saved, 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(listedPath, version);
    expect((await listOfflineAssets()).get(listedPath)).toBe(version);
    listFiles(
      pageListDouble({
        assetPaths: asTargetNamespace('file', [listedPath]),
        assetVersions: new Map([[listedPath, version]]),
      }),
    );
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<BareImg src={`/${authoredPath}`} alt="Photo" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(linkRead().state.status).toBe('pending');
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await savedCopyShown(view.container, saved);
  });

  test('a page image whose file the loaded listing no longer holds offers Retry, not the copy saved before it was removed, when the first read of its link waits offline after the Cloud could not be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/removed.png';
    const version = '"media/removed.png@v-1"';
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(pixelBytes(), 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    expect((await listOfflineAssets()).get(path)).toBe(version);
    listFiles(listedAt('media/kept.png', '"media/kept.png@v-1"'));
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<BareImg src={`/${path}`} alt="Photo" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(memberReadsOf(desktop, path)).toBe(2);
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await mediaUnavailable(view.container);
    expect(view.container.querySelector('img')).toBeNull();
  });

  test('a file image view whose file the loaded listing no longer holds offers Retry, not the copy saved before it was removed, when the first read of its link waits offline after the Cloud could not be reached', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const path = 'media/row-removed.png';
    const version = '"media/row-removed.png@v-1"';
    answerMemberReadsInTurn(desktop, [
      linkAnswer(objectLink(pixelBytes(), 'image/png'), {
        etag: version,
        type: 'image/png',
        expiresInMs: LINK_LIFETIME_MS,
      }),
      cloudUnreachable,
    ]);
    await savedOnThisComputer(path, version);
    expect((await listOfflineAssets()).get(path)).toBe(version);
    listFiles(listedAt('media/kept.png', '"media/kept.png@v-1"'));
    retriesWithoutBackoff();
    offlineOnceALinkReadSchedulesItsRetry();

    const view = renderWithI18n(<AssetPreview assetPath={path} mediaKind="image" />);

    await waitFor(() => expect(linkRead().state.fetchStatus).toBe('paused'));
    expect(memberReadsOf(desktop, path)).toBe(2);
    expect(transportKind(linkRead().state.fetchFailureReason)).toBe('network');
    await waitFor(() => expect(retryButton(view.container)).toBeVisible());
    expect(view.container.querySelector('img')).toBeNull();
  });

  test.for([
    { code: 'NOT_FOUND', status: 404 },
    { code: 'FORBIDDEN', status: 403 },
  ] as const)(
    'a file image view opened from a Files row offered offline offers Retry, not its saved copy, when the Cloud refuses its link read with $status',
    async ({ code, status }) => {
      const desktop = showCloudBrainInDesktopWindow();
      const path = `media/row-refused-${status}.png`;
      const version = `"${path}@v-1"`;
      answerMemberReadsInTurn(desktop, [
        linkAnswer(objectLink(pixelBytes(), 'image/png'), {
          etag: version,
          type: 'image/png',
          expiresInMs: LINK_LIFETIME_MS,
        }),
        cloudRefusal(code),
      ]);
      await savedOnThisComputer(path, version);
      listFiles(listedAt(path, version));
      expect(await filesRowOffersOffline(path, version)).toBe(true);

      const view = renderWithI18n(<AssetPreview assetPath={path} mediaKind="image" />);

      await waitFor(() => expect(retryButton(view.container)).toBeVisible());
      expect(memberReadsOf(desktop, path)).toBe(2);
      expect(classifyPublicApiError(linkRead().state.error).status).toBe(status);
      expect(view.container.querySelector('img')).toBeNull();
    },
  );

  test.for([
    { code: 'NOT_FOUND', status: 404 },
    { code: 'FORBIDDEN', status: 403 },
  ] as const)(
    'a page image whose link read the Cloud refuses with $status offers Retry, not its saved copy',
    async ({ code, status }) => {
      const desktop = showCloudBrainInDesktopWindow();
      const path = `media/refused-${status}.png`;
      const version = `"${path}@v-1"`;
      answerMemberReadsInTurn(desktop, [
        linkAnswer(objectLink(pixelBytes(), 'image/png'), {
          etag: version,
          type: 'image/png',
          expiresInMs: LINK_LIFETIME_MS,
        }),
        cloudRefusal(code),
      ]);
      await savedOnThisComputer(path, version);
      listFiles(listedAt(path, version));

      const view = renderWithI18n(<BareImg src={`/${path}`} alt="Photo" />);

      await mediaUnavailable(view.container);
      expect(memberReadsOf(desktop, path)).toBe(2);
      expect(classifyPublicApiError(linkRead().state.error).status).toBe(status);
      expect(view.container.querySelector('img')).toBeNull();
    },
  );
});

expectPageListDoublesToConform('useOptionalPageList');
