import { MarkdownManager } from '@inkeep/openknowledge-core';
import type {
  CloudAssetFileStatus,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
  CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { defaultScheduler, notifyManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Extension, type JSONContent } from '@tiptap/core';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { resetArrivingAssetLinks } from '@/lib/arriving-asset-links';
import {
  type CloudMediaWindow,
  objectLink,
  PIXEL_PNG,
  showCloudBrainInDesktopWindow,
} from '@/lib/cloud-media-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { EditorClipboard } from '../clipboard/index';

const listing = pageListDouble();

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));

const pdfDocuments: string[] = [];
let pdfLoadError: Error | null = null;

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfDocuments.push(url);
    return {
      promise:
        pdfLoadError === null
          ? Promise.resolve({ numPages: 0, destroy: async () => undefined })
          : Promise.reject(pdfLoadError),
      destroy: async () => undefined,
    };
  },
}));

const { Image } = await import('./Image');
const { ImageViewer } = await import('../image-viewer/ImageViewer');
const { Video } = await import('./Video');
const { Audio } = await import('./Audio');
const { File } = await import('./File');
const { Pdf } = await import('./Pdf');
await import('pdfjs-dist');
const { sharedExtensions } = await import('../extensions/shared');
const { setEditorDocName } = await import('../extensions/doc-context');
const { uploadDecorationPlugin } = await import('../image-upload/index');
const { createEditorClipboard } = await import('../clipboard/index');

const PREFIX = 'ok-local-asset://0123456789abcdef0123456789abcdef/';
const CLOUD_BRAIN_PATH = '/projects/0195ca00-0000-7000-8000-0000000000d1';
const WAITING: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'docs/shot.png',
  status: { kind: 'waiting-for-connection' },
};

afterEach(() => {
  cleanup();
  resetArrivingAssetLinks();
  listing.assetPaths = new Set();
  listing.filePaths = new Set();
  listing.loading = false;
  pdfDocuments.length = 0;
  pdfLoadError = null;
  window.history.replaceState(null, '', '/');
});

function localFile(root: 'staging' | 'folder', path: string): CloudLocalRenderFile {
  return { path, root, url: `${PREFIX}${root}/${path}` };
}

function desktopRendering(...files: CloudLocalRenderFile[]): CloudMediaWindow {
  const shown = showCloudBrainInDesktopWindow();
  shown.local.renderLocally({ prefix: PREFIX, files });
  shown.answerLinks(() => PIXEL_PNG);
  return shown;
}

function listed(...paths: string[]): void {
  listing.assetPaths = new Set(paths);
  listing.filePaths = new Set(paths);
}

function placeholderState(): string | null {
  return (
    document
      .querySelector('[data-testid="asset-upload-placeholder"]')
      ?.getAttribute('data-upload-state') ?? null
  );
}

function imageSource(alt: string): string | null {
  return screen.getByAltText(alt).getAttribute('src');
}

function sourcesOf(selector: string): () => readonly string[] {
  const seen: string[] = [];
  const note = (value: string | null) => {
    if (value !== null && value !== '' && seen.at(-1) !== value) seen.push(value);
  };
  const read = (records: readonly MutationRecord[]) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target instanceof Element && record.target.matches(selector)) {
          note(record.oldValue);
          note(record.target.getAttribute('src'));
        }
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(selector)) note(node.getAttribute('src'));
        for (const inner of node.querySelectorAll(selector)) note(inner.getAttribute('src'));
      }
    }
  };
  const observer = new MutationObserver(read);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src'],
    attributeOldValue: true,
  });
  onTestFinished(() => observer.disconnect());
  return () => {
    read(observer.takeRecords());
    return [...seen];
  };
}

function everShown(selector: string): () => boolean {
  let shown = document.querySelector(selector) !== null;
  const observer = new MutationObserver(() => {
    if (document.querySelector(selector) !== null) shown = true;
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    observer.takeRecords();
    if (document.querySelector(selector) !== null) shown = true;
    return shown;
  };
}

describe('a pasted image waiting for the network', () => {
  test.each([
    ['a Desktop cloud window', 'desktop'],
    ['a browser tab', 'browser'],
  ] as const)('renders in %s from where this host can read it', async (_label, kind) => {
    const sources = sourcesOf('img[alt="shot"]');
    if (kind === 'desktop') {
      desktopRendering(localFile('staging', 'docs/shot.png')).local.seed([WAITING]);
    } else {
      window.history.replaceState(null, '', `${CLOUD_BRAIN_PATH}/docs/note`);
      listed('docs/shot.png');
    }

    renderWithI18n(<Image src="/docs/shot.png" alt="shot" />);

    if (kind === 'desktop') {
      await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/docs/shot.png`));
      await waitFor(() => expect(placeholderState()).toBe('waiting-for-connection'));
    } else {
      expect(imageSource('shot')).toBe(
        '/v1/brains/0195ca00-0000-7000-8000-0000000000d1/assets/download?path=%2Fdocs%2Fshot.png',
      );
      expect(placeholderState()).toBeNull();
    }
  });

  test.each([
    ['settled', { kind: 'settled', relPath: 'docs/shot.png', finalPath: 'docs/shot.png' }],
    [
      'answered as a copy of bytes the cloud already holds',
      {
        kind: 'created',
        relPath: 'docs/shot.png',
        root: 'staging',
        reservedPath: 'docs/shot.png',
        uploadId: null,
        deduped: true,
      },
    ],
  ] as const satisfies readonly (readonly [string, CloudAssetStatusEvent])[])(
    'keeps showing the image, not not-found, while the listing has not yet caught up with its upload %s',
    async (_label, settle) => {
      const sources = sourcesOf('img[alt="shot"]');
      const desktop = desktopRendering(localFile('staging', 'docs/shot.png'));
      desktop.local.seed([WAITING]);
      renderWithI18n(<Image src="/docs/shot.png" alt="shot" />);
      await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/docs/shot.png`));
      const notFound = everShown('[data-image-error-kind="not-found"]');
      const shownWhilePending = screen.getByAltText('shot');

      desktop.local.renderLocally({ prefix: PREFIX, files: [] });
      const asked = desktop.local.asks();
      act(() => desktop.local.emit(settle));

      await waitFor(() => expect(desktop.local.asks()).toBeGreaterThan(asked));
      await waitFor(() => expect(imageSource('shot')).toBe(PIXEL_PNG));
      expect(screen.getByAltText('shot')).toBe(shownWhilePending);
      expect(notFound()).toBe(false);
      expect(placeholderState()).toBeNull();
    },
  );

  test('renders from disk at once while the cloud listing is still loading', async () => {
    const sources = sourcesOf('img[alt="shot"]');
    desktopRendering(
      localFile('staging', 'docs/shot.png'),
      localFile('staging', 'docs/report.pdf'),
    );
    listing.loading = true;
    renderWithI18n(
      <>
        <Image src="/docs/shot.png" alt="shot" />
        <Pdf src="/docs/report.pdf" />
      </>,
    );

    await waitFor(() => expect(sources()[0]).toBe(`${PREFIX}staging/docs/shot.png`));
    await waitFor(() => expect(pdfDocuments).toEqual([`${PREFIX}staging/docs/report.pdf`]));
  });

  test('renders its own local copy rather than the cloud candidates of its srcset', async () => {
    const sources = sourcesOf('img[alt="shot"]');
    desktopRendering(localFile('staging', 'docs/shot.png'));
    renderWithI18n(
      <Image src="/docs/shot.png" alt="shot" srcset="/docs/shot.png 1x, /docs/shot@2x.png 2x" />,
    );

    await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/docs/shot.png`));
    expect(screen.getByAltText('shot').getAttribute('srcset')).toBeNull();
  });

  test('is never reported missing while it is absent from the cloud listing', async () => {
    const sources = sourcesOf('img[alt="shot"]');
    desktopRendering(localFile('staging', 'docs/shot.png'));
    renderWithI18n(<Image src="/docs/shot.png" alt="shot" />);
    await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/docs/shot.png`));
    const notFound = everShown('[data-image-error-kind="not-found"]');

    await waitFor(() => expect(imageSource('shot')).toBe(PIXEL_PNG));
    expect(notFound()).toBe(false);
  });

  test('keeps a staged image in the editor when its Cloud link cannot be read', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const bytes = Uint8Array.from(atob(PIXEL_PNG.split(',')[1] ?? ''), (value) =>
      value.charCodeAt(0),
    );
    const local = objectLink(bytes, 'image/png');
    desktop.local.renderLocally({
      prefix: PREFIX,
      files: [{ path: 'docs/shot.png', root: 'staging', url: local }],
    });
    desktop.local.seed([WAITING]);
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => onlineManager.setOnline(previousOnline));
    onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
    const mayAnswer = Promise.withResolvers<void>();
    onTestFinished(() => mayAnswer.resolve());
    desktop.endpoint.answerCloud('brains.assets.lookup', async () => {
      await mayAnswer.promise;
      return desktop.endpoint.stateAnswer('cloud_unreachable');
    });
    renderWithI18n(<Image src="/docs/shot.png" alt="shot" loading="eager" />);

    await waitFor(() => expect(screen.getByAltText('shot').getAttribute('src')).toBe(local));
    mayAnswer.resolve();
    await waitFor(() =>
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .find((query) => query.meta?.diagnostic === 'asset-link')?.state.status,
      ).toBe('error'),
    );
    expect(screen.getByAltText('shot').getAttribute('src')).toBe(local);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('shows the terminal state for an image with no source', async () => {
    renderWithI18n(<Image src={undefined} alt="undefined image" />);

    await waitFor(() =>
      expect(screen.getByTestId('image-slot')).toHaveAttribute(
        'data-image-error-kind',
        'not-found',
      ),
    );
  });

  test('shows media unavailable when both the local image and Cloud link fail', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const local = objectLink(new TextEncoder().encode('not an image'), 'image/png');
    desktop.local.renderLocally({
      prefix: PREFIX,
      files: [{ path: 'docs/broken.png', root: 'staging', url: local }],
    });
    desktop.local.seed([{ ...WAITING, relPath: 'docs/broken.png' }]);
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => onlineManager.setOnline(previousOnline));
    onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
    const mayAnswer = Promise.withResolvers<void>();
    onTestFinished(() => mayAnswer.resolve());
    desktop.endpoint.answerCloud('brains.assets.lookup', async () => {
      await mayAnswer.promise;
      return desktop.endpoint.stateAnswer('cloud_unreachable');
    });
    renderWithI18n(<Image src="/docs/broken.png" alt="broken" loading="eager" />);

    await waitFor(() => expect(screen.getByAltText('broken').getAttribute('src')).toBe(local));
    mayAnswer.resolve();
    await waitFor(() =>
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .find((query) => query.meta?.diagnostic === 'asset-link')?.state.status,
      ).toBe('error'),
    );
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByAltText('broken')).toBeNull();
  });

  test('keeps a refused local image loading while its Cloud link is pending', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const local = objectLink(new TextEncoder().encode('not an image'), 'image/png');
    desktop.local.renderLocally({
      prefix: PREFIX,
      files: [{ path: 'docs/refused.png', root: 'staging', url: local }],
    });
    desktop.local.seed([{ ...WAITING, relPath: 'docs/refused.png' }]);
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => onlineManager.setOnline(previousOnline));
    onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
    const mayAnswer = Promise.withResolvers<void>();
    onTestFinished(() => mayAnswer.resolve());
    desktop.endpoint.answerCloud('brains.assets.lookup', async () => {
      await mayAnswer.promise;
      return desktop.endpoint.stateAnswer('cloud_unreachable');
    });
    renderWithI18n(<Image src="/docs/refused.png" alt="refused" loading="eager" />);

    await waitFor(() => expect(screen.getByAltText('refused').getAttribute('src')).toBeNull());
    expect(screen.getByRole('status', { name: 'Loading image' })).toBeTruthy();
    expect(screen.queryByRole('img', { name: "Image couldn't be displayed: refused" })).toBeNull();
    mayAnswer.resolve();
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  });
});

describe('a pending staged video, song or PDF', () => {
  test.each([
    ['video', 'docs/clip.mp4', (src: string) => <Video src={src} />],
    ['audio', 'docs/song.mp3', (src: string) => <Audio src={src} />],
  ] as const)('plays its %s from disk beside its waiting state', async (tag, path, view) => {
    const sources = sourcesOf(tag);
    desktopRendering(localFile('staging', path)).local.seed([{ ...WAITING, relPath: path }]);
    renderWithI18n(view(`/${path}`));

    await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/${path}`));
    await waitFor(() => expect(placeholderState()).toBe('waiting-for-connection'));
  });

  test('opens a staged PDF from disk beside its waiting state', async () => {
    desktopRendering(localFile('staging', 'docs/report.pdf')).local.seed([
      { ...WAITING, relPath: 'docs/report.pdf' },
    ]);
    renderWithI18n(<Pdf src="/docs/report.pdf" />);

    await waitFor(() => expect(pdfDocuments.at(-1)).toBe(`${PREFIX}staging/docs/report.pdf`));
    await waitFor(() => expect(placeholderState()).toBe('waiting-for-connection'));
  });

  test('shows media unavailable when both the local PDF and Cloud link fail', async () => {
    const desktop = showCloudBrainInDesktopWindow();
    const local = objectLink(new TextEncoder().encode('not a PDF'), 'application/pdf');
    desktop.local.renderLocally({
      prefix: PREFIX,
      files: [{ path: 'docs/broken.pdf', root: 'staging', url: local }],
    });
    desktop.local.seed([{ ...WAITING, relPath: 'docs/broken.pdf' }]);
    pdfLoadError = new Error('local PDF failed');
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => {
      onlineManager.setOnline(previousOnline);
      notifyManager.setScheduler(defaultScheduler);
      pdfLoadError = null;
    });
    desktop.endpoint.answerCloud('brains.assets.lookup', () =>
      desktop.endpoint.stateAnswer('cloud_unreachable'),
    );
    const { container } = renderWithI18n(<Pdf src="/docs/broken.pdf" />);

    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector('.ok-pdf')).toBeNull();
  });
});

describe('a local render URL written into the document', () => {
  const authored = `${PREFIX}staging/docs/shot.png`;

  test.each([
    ['an image', <Image key="image" src={authored} alt="authored" />],
    ['a video', <Video key="video" src={authored} />],
    ['a song', <Audio key="audio" src={authored} />],
    ['an attachment', <File key="file" src={authored} name="authored" />],
    ['a PDF', <Pdf key="pdf" src={authored} />],
  ])(
    'renders nothing as %s, even when the window renders that path from disk',
    async (_label, element) => {
      const desktop = desktopRendering(localFile('staging', 'docs/shot.png'));
      const { container } = renderWithI18n(element);
      await waitFor(() => expect(desktop.local.asks()).toBeGreaterThan(0));

      expect(container.querySelector('img, video, audio, a, canvas, .ok-pdf')).toBeNull();
      expect(container.innerHTML).not.toContain('ok-local-asset');
      expect(pdfDocuments).toEqual([]);
      expect(desktop.local.writes).toEqual([]);
    },
  );

  test.each([
    [
      'upper case and stray spaces',
      ` OK-LOCAL-ASSET://${authored.slice('ok-local-asset://'.length)}`,
    ],
    ['a tab inside the scheme', authored.replace('local', 'lo\tcal')],
  ])('is still refused when written with %s', (_label, src) => {
    desktopRendering();
    const { container } = renderWithI18n(<Image src={src} alt="authored" />);

    expect(container.querySelector('img')).toBeNull();
  });

  test('is dropped from an image’s srcset and a video’s poster', async () => {
    desktopRendering();
    listed('docs/shot.png', 'docs/clip.mp4');
    const { container } = renderWithI18n(
      <>
        <Image src="/docs/shot.png" alt="shot" srcset={`${authored} 2x, /docs/shot.png 1x`} />
        <Video src="/docs/clip.mp4" poster={authored} />
      </>,
    );

    await waitFor(() => expect(imageSource('shot')).toBe(PIXEL_PNG));
    expect(screen.getByAltText('shot').getAttribute('srcset')).toBeNull();
    expect(container.querySelector('video')?.getAttribute('poster')).not.toBe(authored);
    expect(container.innerHTML).not.toContain('ok-local-asset');
  });
});

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function EditorHost({
  onEditor,
  content,
  clipboard,
}: {
  onEditor: (editor: Editor) => void;
  content: JSONContent;
  clipboard?: EditorClipboard;
}) {
  const editor = useEditor({
    extensions: [...sharedExtensions, uploadDecoration],
    content,
    editorProps: clipboard?.editorProps ?? {},
    immediatelyRender: true,
    onCreate: ({ editor: created }) => clipboard?.attach(created.view),
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

const STAGED_PDF = 'docs/report.pdf';
const STAGED_PDF_URL = `${PREFIX}staging/${STAGED_PDF}`;
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function stagedPdfStatus(status: CloudAssetFileStatus): CloudAssetStatusEntry {
  return { kind: 'status', relPath: STAGED_PDF, root: 'staging', status };
}

async function mountedPage(content: JSONContent, clipboard?: EditorClipboard): Promise<Editor> {
  let editor: Editor | null = null;
  renderWithI18n(
    <EditorHost
      content={content}
      clipboard={clipboard}
      onEditor={(mounted) => {
        editor = mounted;
      }}
    />,
  );
  await waitFor(() => expect(editor).not.toBeNull());
  const mounted = editor as Editor | null;
  if (mounted === null) throw new Error('the editor never mounted');
  setEditorDocName(mounted, 'docs/note');
  return mounted;
}

describe('a staged PDF in the page', () => {
  test('embedded as a PDF viewer pasted into the page, it opens from disk through pdf.js beside its waiting state', async () => {
    desktopRendering(localFile('staging', STAGED_PDF)).local.seed([
      stagedPdfStatus({ kind: 'waiting-for-connection' }),
    ]);
    const editor = await mountedPage(
      { type: 'doc', content: [{ type: 'paragraph' }] },
      createEditorClipboard({}),
    );
    const embed = `<Pdf src="/${STAGED_PDF}" />`;
    const clipboardData = new Map([
      ['text/x-gfm', embed],
      ['text/plain', embed],
    ]);

    act(() => {
      editor.view.dom.dispatchEvent(
        Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
          clipboardData: {
            types: [...clipboardData.keys()],
            files: { length: 0 },
            getData: (type: string) => clipboardData.get(type) ?? '',
          },
        }),
      );
    });

    expect(markdown.serialize(editor.getJSON())).toContain(embed);
    await waitFor(() => expect(pdfDocuments.at(-1)).toBe(STAGED_PDF_URL));
    await waitFor(() => expect(placeholderState()).toBe('waiting-for-connection'));
    expect(document.querySelector('.ok-pdf')).not.toBeNull();
  });
});

test('the viewer copy of an image rendered from disk cannot start a native drag, since it sits outside the editor that moves the page image', async () => {
  const local = `${PREFIX}folder/docs/shot.png`;
  const image = {
    element: document.createElement('img'),
    src: local,
    alt: 'from disk',
    caption: 'from disk',
    name: 'shot.png',
    authoredSrc: null,
    assetPath: null,
    crossOrigin: undefined,
    referrerPolicy: undefined,
  };
  renderWithI18n(
    <ImageViewer
      images={[image]}
      index={0}
      open
      onPage={() => {}}
      onOpenChange={() => {}}
      onClosed={() => {}}
    />,
  );

  await waitFor(() =>
    expect(document.querySelector('[data-image-viewer-stage] img[alt="from disk"]')).not.toBeNull(),
  );
  expect(
    document
      .querySelector('[data-image-viewer-stage] img[alt="from disk"]')
      ?.getAttribute('draggable'),
  ).toBe('false');
});

expectPageListDoublesToConform('useOptionalPageList');
