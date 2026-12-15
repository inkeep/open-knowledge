import { sharedExtensions } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { createPublicApiClient, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { documentItem, linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DECODABLE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const server = vi.hoisted(() => ({
  sharedFiles: new Set<string>(),
  embedAnswers: new Map<string, (AssetItem | 'unavailable')[]>(),
  requests: [] as string[],
  lookups: [] as string[],
  unavailable: false,
  gateway: false,
  unavailablePaths: new Set<string>(),
  heldPaths: new Map<string, Promise<void>>(),
  lookup: vi.fn(),
  settled: vi.fn(),
  assetsLookup: vi.fn(),
  pdfDocument: vi.fn(() => ({
    promise: new Promise(() => {}),
    destroy: async () => {},
    destroyed: false,
  })),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.test.js' },
  getDocument: server.pdfDocument,
}));

vi.mock('@/cloud-web/shell-data', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      server.requests.push(url.pathname);
      if (url.pathname.endsWith('/assets/lookup')) {
        const reference = url.searchParams.get('reference');
        const lookup =
          reference === null ? `path=${url.searchParams.get('path')}` : `reference=${reference}`;
        server.lookups.push(lookup);
        const answer = server.embedAnswers.get(lookup)?.shift();
        const refusal =
          answer === undefined
            ? publicApiErrorEnvelope('NOT_FOUND', 'Asset not found')
            : answer === 'unavailable'
              ? publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Project busy')
              : null;
        return refusal === null
          ? Response.json(answer)
          : new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
      }
      if (url.pathname === '/v1/brains/11111111-2222-4333-8444-555555555555/documents/lookup') {
        const path = url.searchParams.get('path') ?? '';
        server.lookup(path);
        await server.heldPaths.get(path);
        if (server.gateway)
          return new Response('<html><body>Not Found</body></html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        if (server.unavailable || server.unavailablePaths.has(path))
          return Response.json(
            { defined: true, code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
            { status: 503 },
          );
        if (!server.sharedFiles.has(path))
          return Response.json(
            { defined: true, code: 'NOT_FOUND', message: 'Document not found' },
            { status: 404 },
          );
        return Response.json(documentItem(path));
      }
      return Response.json(
        { defined: true, code: 'NOT_FOUND', message: 'Not found' },
        { status: 404 },
      );
    },
  });
  return {
    accountApiOf: () => ({
      brains: {
        documents: {
          lookup: (...args: Parameters<typeof client.brains.documents.lookup>) =>
            client.brains.documents.lookup(...args).finally(() => server.settled(args[0].path)),
        },
        assets: {
          lookup: (...args: Parameters<typeof client.brains.assets.lookup>) => {
            server.assetsLookup(args[0]);
            return client.brains.assets.lookup(...args);
          },
        },
      },
    }),
  };
});

const { InternalLinkPropPanel } = await import('./extensions/InternalLinkPropPanel');
const { WikiLinkPropPanel } = await import('./extensions/WikiLinkPropPanel');
const { findMarkIdAt } = await import('./extensions/mark-identity');
const { markIdentityPlugin } = await import('./extensions/mark-identity');
const { Extension } = await import('@tiptap/core');
const { Image } = await import('./components/Image');
const { Audio } = await import('./components/Audio');
const { Pdf } = await import('./components/Pdf');
await import('pdfjs-dist');
const { File } = await import('./components/File');
const { scopeExtensionsToDocument, sharedExtensions: appExtensions } = await import(
  './extensions/shared'
);
const { setEditorDocName } = await import('./extensions/doc-context');

const readers: readonly { reader: string; access: FileAccess }[] = [
  {
    reader: 'workspace member outside the project',
    access: {
      kind: 'file',
      workspaceId: 'review-crew',
      brainId: '11111111-2222-4333-8444-555555555555',
      documentId: '22222222-2222-4333-8444-555555555555',
      docName: 'f-shared',
      docExt: '.md',
      principalId: 'member-mira',
      capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
        .capabilities,
    },
  },
  {
    reader: 'guest',
    access: {
      kind: 'file',
      workspaceId: 'review-crew',
      brainId: '11111111-2222-4333-8444-555555555555',
      documentId: '22222222-2222-4333-8444-555555555555',
      docName: 'f-shared',
      docExt: '.md',
      principalId: 'guest-gus',
      capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
        .capabilities,
    },
  },
];

let editor: Editor | null = null;

beforeEach(() => {
  focusManager.setFocused(false);
  onlineManager.setEventListener(() => undefined);
  onlineManager.setOnline(true);
});

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  editor?.destroy();
  editor = null;
  queryClient.clear();
  server.sharedFiles.clear();
  server.embedAnswers.clear();
  server.requests = [];
  server.lookups = [];
  server.unavailable = false;
  server.gateway = false;
  server.unavailablePaths.clear();
  server.heldPaths.clear();
  server.lookup.mockReset();
  server.settled.mockReset();
  server.assetsLookup.mockReset();
});

function Frame({ access, children }: { access: FileAccess | null; children: ReactNode }) {
  return (
    <FileAccessContext value={access}>
      <PageListProvider enabled={false}>
        <TooltipProvider>{children}</TooltipProvider>
      </PageListProvider>
    </FileAccessContext>
  );
}

function shareEmbed(path: string, ...answers: (AssetItem | 'unavailable')[]) {
  server.embedAnswers.set(`path=${path}`, answers);
}

function shareEmbedReference(reference: string, ...answers: AssetItem[]) {
  server.embedAnswers.set(`reference=${reference}`, answers);
}

const PAGE = 'notes/page';

function SharedPage({ markdown }: { markdown: string }) {
  const extensions = scopeExtensionsToDocument(appExtensions, PAGE);
  const shown = useEditor({
    extensions,
    editable: false,
    immediatelyRender: true,
    onCreate: ({ editor: created }) => {
      setEditorDocName(created, PAGE);
      created.commands.setContent(
        new MarkdownManager({ extensions }).parse(markdown, { sourcePath: PAGE }) as object,
      );
    },
  });
  return (
    <SingleFileModeProvider>
      <EditorContent editor={shown} />
    </SingleFileModeProvider>
  );
}

async function settledRequests(): Promise<readonly string[]> {
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return server.requests;
}

function linkEditor(href: string): { editor: Editor; nodeId: string } {
  const created = new Editor({
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testMarkIdentity',
        addProseMirrorPlugins: () => [markIdentityPlugin({ markTypes: ['link'] })],
      }),
    ],
    editable: false,
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'linked page', marks: [{ type: 'link', attrs: { href } }] },
          ],
        },
      ],
    },
  });
  editor = created;
  const nodeId = findMarkIdAt(created.state, 2, 'link');
  if (nodeId === null) throw new Error('link mark not registered');
  return { editor: created, nodeId };
}

function mountLink(access: FileAccess | null, href = 'f2-linked.md') {
  const { editor: created, nodeId } = linkEditor(href);
  renderWithI18n(
    <Frame access={access}>
      <InternalLinkPropPanel
        editor={created}
        nodeId={nodeId}
        sourceDocName="f-shared"
        onClose={() => {}}
        onNavigate={() => false}
      />
    </Frame>,
  );
}

function mountWikiLink(access: FileAccess | null, target: string) {
  const created = new Editor({ extensions: sharedExtensions, editable: false });
  editor = created;
  const node = { attrs: { target, alias: null, anchor: null }, nodeSize: 1 };
  const fake = {
    state: { doc: { nodeAt: () => node } },
    view: created.view,
  } as unknown as Editor;
  renderWithI18n(
    <Frame access={access}>
      <WikiLinkPropPanel
        editor={fake}
        nodeId="wiki-link-under-test"
        getPos={() => 1}
        onClose={() => {}}
        onNavigate={() => false}
      />
    </Frame>,
  );
}

function expectNoWriteActions() {
  expect(screen.queryByRole('button', { name: /Create page/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
}

describe.each(readers)('a $reader reading a shared file', ({ access }) => {
  beforeAll(() => {
    installClients(
      createWebClients({
        cloudServer: pageCloudServer(),
        onSignedIn: () => {},
      }),
    );
  });

  test('a link to a page they cannot open says so and offers no write actions', async () => {
    mountLink(access);
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup.mock.calls.flat().toSorted()).toEqual([
      'f2-linked',
      'f2-linked.md',
      'f2-linked.mdx',
    ]);
    expectNoWriteActions();
    expect(screen.queryByText('Page not found')).toBeNull();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
  });

  test('a link to another page shared with them opens it', async () => {
    server.sharedFiles.add('f2-linked.md');
    mountLink(access);
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a link whose check fails for a moment says so and opens after Try again', async () => {
    server.sharedFiles.add('f2-linked.md');
    server.unavailable = true;
    mountLink(access);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    server.unavailable = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
  });

  test('a wiki link whose check fails for a moment says so and opens after Try again', async () => {
    server.sharedFiles.add('f4-second.mdx');
    server.unavailable = true;
    mountWikiLink(access, 'f4-second');
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f4-second' })).toBeNull();
    server.unavailable = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f4-second' });
    expect(link.getAttribute('href')).toBe('#/f4-second.mdx');
  });

  test('a link whose check is answered by a page that is not the server says the check failed', async () => {
    server.sharedFiles.add('f2-linked.md');
    server.gateway = true;
    mountLink(access);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    server.gateway = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
  });

  test('a link above the shared file stays an unrecognized link', async () => {
    mountLink(access, '../budget.md');

    expect(
      await screen.findByRole('dialog', { name: 'Unrecognized link: ../budget.md' }),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: '../budget.md' })).toBeNull();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a wiki link to another page shared with them opens it', async () => {
    server.sharedFiles.add('f4-second.mdx');
    mountWikiLink(access, 'f4-second');
    const link = await screen.findByRole('link', { name: 'f4-second' });
    expect(link.getAttribute('href')).toBe('#/f4-second.mdx');
    expect(server.lookup.mock.calls.flat().toSorted()).toEqual([
      'f4-second',
      'f4-second.md',
      'f4-second.mdx',
    ]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a wiki link to a page they cannot open says so and offers no write actions', async () => {
    mountWikiLink(access, 'f3-unrelated');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup.mock.calls.flat().toSorted()).toEqual([
      'f3-unrelated',
      'f3-unrelated.md',
      'f3-unrelated.mdx',
    ]);
    expectNoWriteActions();
  });

  test('a wiki link to a name held by both an md and an mdx page opens the md page', async () => {
    server.sharedFiles.add('f5-both.md');
    server.sharedFiles.add('f5-both.mdx');
    mountWikiLink(access, 'f5-both');
    const link = await screen.findByRole('link', { name: 'f5-both' });
    expect(link.getAttribute('href')).toBe('#/f5-both.md');
    expect(server.lookup).toHaveBeenCalledTimes(3);
  });

  test('a wiki link opens its md page even when the mdx page answers first', async () => {
    server.sharedFiles.add('f5-both.md');
    server.sharedFiles.add('f5-both.mdx');
    const { promise: mdAnswer, resolve: answerMd } = Promise.withResolvers<void>();
    server.heldPaths.set('f5-both.md', mdAnswer);
    mountWikiLink(access, 'f5-both');
    await vi.waitFor(() => expect(server.settled).toHaveBeenCalledWith('f5-both.mdx'));
    expect(screen.queryByRole('link', { name: 'f5-both' })).toBeNull();
    answerMd();
    const link = await screen.findByRole('link', { name: 'f5-both' });
    expect(link.getAttribute('href')).toBe('#/f5-both.md');
  });

  test('a wiki link whose md check fails for a moment says so even when its mdx page answers', async () => {
    server.sharedFiles.add('f6-split.mdx');
    server.unavailablePaths.add('f6-split.md');
    mountWikiLink(access, 'f6-split');
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(server.lookup.mock.calls.flat()).toContain('f6-split.mdx');
    expect(screen.queryByRole('link', { name: 'f6-split' })).toBeNull();
  });

  test('a link the editor wrote with .md to an mdx page opens the mdx page', async () => {
    server.sharedFiles.add('f7-guide.mdx');
    mountLink(access, './f7-guide.md');
    const link = await screen.findByRole('link', { name: 'f7-guide' });
    expect(link.getAttribute('href')).toBe('#/f7-guide.mdx');
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
  });

  test('a wiki link to a text document opens it at its full file name', async () => {
    server.sharedFiles.add('Makefile');
    mountWikiLink(access, 'Makefile');
    const link = await screen.findByRole('link', { name: 'Makefile' });
    expect(link.getAttribute('href')).toBe('#/Makefile');
  });

  test('a wiki link to a page whose name ends in .md opens that page before the page of its stem', async () => {
    server.sharedFiles.add('f8-beta.md.md');
    server.sharedFiles.add('f8-beta.md');
    mountWikiLink(access, 'f8-beta.md');
    const link = await screen.findByRole('link', { name: 'f8-beta.md' });
    expect(link.getAttribute('href')).toBe('#/f8-beta.md.md');
  });

  test('a wiki link naming the shared file plus an extension opens the page of that full name', async () => {
    server.sharedFiles.add('f-shared.md.md');
    mountWikiLink(access, 'f-shared.md');
    const link = await screen.findByRole('link', { name: 'f-shared.md' });
    expect(link.getAttribute('href')).toBe('#/f-shared.md.md');
  });

  test('a wiki link ending in .md opens the mdx page of its stem when no page has the full name', async () => {
    server.sharedFiles.add('f9-gamma.mdx');
    mountWikiLink(access, 'f9-gamma.md');
    const link = await screen.findByRole('link', { name: 'f9-gamma.md' });
    expect(link.getAttribute('href')).toBe('#/f9-gamma.mdx');
  });

  test('a wiki link to the shared file itself resolves without asking the server', async () => {
    mountWikiLink(access, 'f-shared');
    expect(await screen.findByRole('dialog', { name: 'Wiki link: f-shared' })).toBeTruthy();
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a revoked link stays refused when a later check fails for a moment', async () => {
    server.sharedFiles.add('f2-linked.md');
    mountLink(access);
    expect(await screen.findByRole('link', { name: 'f2-linked' })).toBeTruthy();
    server.sharedFiles.delete('f2-linked.md');
    await queryClient.refetchQueries();
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    server.unavailable = true;
    await queryClient.refetchQueries();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.status),
    ).toContain('error');
    expect(screen.getByText("You don't have access to this page.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
  });

  test('a link whose share is revoked says so on the next check', async () => {
    server.sharedFiles.add('f2-linked.md');
    mountLink(access);
    expect(await screen.findByRole('link', { name: 'f2-linked' })).toBeTruthy();
    server.sharedFiles.delete('f2-linked.md');
    await queryClient.refetchQueries();
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
  });

  test.each([
    {
      kind: 'image',
      element: <Image src="/assets/page.png" alt="page" />,
      path: 'assets/page.png',
    },
    {
      kind: 'attachment',
      element: <File src="/assets/page.html" name="page.html" />,
      path: 'assets/page.html',
    },
    {
      kind: 'text document embedded like a file',
      element: <File src="/notes.txt" name="notes.txt" />,
      path: 'notes.txt',
    },
  ])(
    'an embedded $kind the server will not give them shows "Not shared with you" and asks once',
    async ({ element, path }) => {
      renderWithI18n(<Frame access={access}>{element}</Frame>);
      expect(await screen.findByText('Not shared with you')).toBeTruthy();
      expect(screen.queryByText("Couldn't load this media.")).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(await settledRequests()).toEqual([`/v1/brains/${access.brainId}/assets/lookup`]);
      expect(server.assetsLookup).toHaveBeenCalledWith({
        brainId: access.brainId,
        documentId: access.documentId,
        path,
        includeDownloadLink: true,
      });
    },
  );

  test.each([
    {
      kind: 'image',
      element: <Image src="/assets/photo.png" alt="photo" />,
      path: 'assets/photo.png',
      rendered: (container: HTMLElement) =>
        container.querySelector('img[alt="photo"]')?.getAttribute('src'),
    },
    {
      kind: 'attachment',
      element: <File src="/assets/archive.zip" name="archive.zip" />,
      path: 'assets/archive.zip',
      rendered: (container: HTMLElement) =>
        container.querySelector('a.ok-file-attachment')?.getAttribute('href'),
    },
  ])(
    'an embedded $kind the server stops giving them shows "Not shared with you" on the next lookup',
    async ({ element, path, rendered }) => {
      const link = `data:application/octet-stream;base64,${btoa(path)}`;
      shareEmbed(path, linkedAssetItem(path, link));
      const view = renderWithI18n(<Frame access={access}>{element}</Frame>);
      await waitFor(() => expect(rendered(view.container)).toBe(link));
      await queryClient.refetchQueries();
      expect(server.assetsLookup).toHaveBeenCalledTimes(2);
      expect(await screen.findByText('Not shared with you')).toBeTruthy();
      expect(rendered(view.container)).toBeUndefined();
    },
  );

  test('an embedded image the server cannot answer for a moment offers Retry, and Retry shows it', async () => {
    const link = DECODABLE_PNG;
    shareEmbed('assets/photo.png', 'unavailable', linkedAssetItem('assets/photo.png', link));
    const view = renderWithI18n(
      <Frame access={access}>
        <Image src="/assets/photo.png" alt="photo" />
      </Frame>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain("Couldn't load this media.");
    expect(screen.queryByText('Not shared with you')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="photo"]')?.getAttribute('src')).toBe(link),
    );
    await expect
      .poll(() => view.container.querySelector<HTMLImageElement>('img[alt="photo"]')?.naturalWidth)
      .toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(server.assetsLookup).toHaveBeenCalledTimes(2);
  });

  test.each([
    {
      kind: 'SVG image',
      element: <Image src="/assets/diagram.svg" alt="diagram" />,
      path: 'assets/diagram.svg',
      rendered: (container: HTMLElement) =>
        container.querySelector('img[alt="diagram"]')?.getAttribute('src'),
    },
    {
      kind: 'audio file',
      element: <Audio src="/assets/voice.mp3" />,
      path: 'assets/voice.mp3',
      rendered: (container: HTMLElement) => container.querySelector('audio')?.getAttribute('src'),
    },
    {
      kind: 'attachment',
      element: <File src="/assets/archive.zip" name="archive.zip" />,
      path: 'assets/archive.zip',
      rendered: (container: HTMLElement) =>
        container.querySelector('a.ok-file-attachment')?.getAttribute('href'),
    },
    {
      kind: 'PDF attachment',
      element: <File src="/assets/brief.pdf" name="brief.pdf" />,
      path: 'assets/brief.pdf',
      rendered: (container: HTMLElement) =>
        container.querySelector('a.ok-file-attachment')?.getAttribute('href'),
    },
    {
      kind: 'upload of no recognized type',
      element: <File src="/files/payload.bin" name="payload.bin" />,
      path: 'files/payload.bin',
      rendered: (container: HTMLElement) =>
        container.querySelector('a.ok-file-attachment')?.getAttribute('href'),
    },
  ])('an embedded $kind loads through the file share', async ({ element, path, rendered }) => {
    const link = `data:application/octet-stream;base64,${btoa(path)}`;
    shareEmbed(path, linkedAssetItem(path, link));
    const view = renderWithI18n(<Frame access={access}>{element}</Frame>);
    await waitFor(() => expect(rendered(view.container)).toBe(link));
    expect(server.assetsLookup).toHaveBeenCalledWith({
      brainId: access.brainId,
      documentId: access.documentId,
      path,
      includeDownloadLink: true,
    });
    expect(screen.queryByText('Not shared with you')).toBeNull();
  });

  test('an embedded PDF opens the link the file share gives it', async () => {
    server.pdfDocument.mockClear();
    shareEmbed(
      'assets/brief.pdf',
      linkedAssetItem('assets/brief.pdf', 'https://files.example.test/signed/brief.pdf'),
    );
    renderWithI18n(
      <Frame access={access}>
        <Pdf src="/assets/brief.pdf" />
      </Frame>,
    );
    await waitFor(() =>
      expect(server.assetsLookup).toHaveBeenCalledWith({
        brainId: access.brainId,
        documentId: access.documentId,
        path: 'assets/brief.pdf',
        includeDownloadLink: true,
      }),
    );
    await waitFor(() =>
      expect(server.pdfDocument).toHaveBeenCalledWith({
        url: 'https://files.example.test/signed/brief.pdf',
      }),
    );
    expect(server.pdfDocument).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Not shared with you')).toBeNull();
  });

  test('a wiki embed found by name in another folder loads by its reference', async () => {
    const link = 'data:image/png;base64,iVBORw0KGgo=';
    shareEmbedReference('photo.png', linkedAssetItem('assets/photo.png', link));
    shareEmbed('assets/photo.png', linkedAssetItem('assets/photo.png', link));
    const view = renderWithI18n(
      <Frame access={{ ...access, docName: PAGE }}>
        <SharedPage markdown="![[photo.png]]" />
      </Frame>,
    );
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="photo.png"]')?.getAttribute('src')).toBe(link),
    );
    expect(screen.queryByText('Not shared with you')).toBeNull();
    await settledRequests();
    expect(server.lookups).toEqual(['reference=photo.png']);
  });

  test('a Markdown image beside the page is asked for by its path', async () => {
    const link = 'data:image/png;base64,iVBORw0KGgo=';
    shareEmbed('notes/img/a.png', linkedAssetItem('notes/img/a.png', link));
    const view = renderWithI18n(
      <Frame access={{ ...access, docName: PAGE }}>
        <SharedPage markdown="![chart](img/a.png)" />
      </Frame>,
    );
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="chart"]')?.getAttribute('src')).toBe(link),
    );
    await settledRequests();
    expect(server.lookups).toEqual(['path=notes/img/a.png']);
  });

  test('a Markdown image whose angle-bracket destination ends in a space is asked for by its path without the space', async () => {
    const link = 'data:image/png;base64,iVBORw0KGgo=';
    shareEmbed('assets/photo.png', linkedAssetItem('assets/photo.png', link));
    const view = renderWithI18n(
      <Frame access={{ ...access, docName: PAGE }}>
        <SharedPage markdown="![chart](</assets/photo.png >)" />
      </Frame>,
    );
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="chart"]')?.getAttribute('src')).toBe(link),
    );
    expect(screen.queryByText('Not shared with you')).toBeNull();
    await settledRequests();
    expect(server.lookups).toEqual(['path=assets/photo.png']);
  });

  test('an embedded image loads with one lookup', async () => {
    shareEmbed(
      'assets/photo.png',
      linkedAssetItem('assets/photo.png', 'data:image/png;base64,iVBORw0KGgo='),
    );
    const view = renderWithI18n(
      <Frame access={access}>
        <Image src="/assets/photo.png" alt="photo" />
      </Frame>,
    );
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="photo"]')?.getAttribute('src')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      ),
    );
    expect(screen.queryByText('Not shared with you')).toBeNull();
    expect(await settledRequests()).toEqual([`/v1/brains/${access.brainId}/assets/lookup`]);
  });
});

test('a brain editor still gets Create page for a missing page', async () => {
  mountLink(null);
  expect(await screen.findByRole('button', { name: /Create page/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  expect(server.lookup).not.toHaveBeenCalled();
});

test('a desktop brain window still gets Create page for a missing page', async () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'main', config: {} },
  });
  try {
    mountLink(null);
    expect(await screen.findByRole('dialog', { name: 'Page not found: f2-linked' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Create page/ })).toBeTruthy();
  } finally {
    Reflect.deleteProperty(window, 'okDesktop');
  }
});

describe('a Brain Viewer reading a page in the brain', () => {
  afterEach(() => setBrowserBrainId(null));

  function enterAsBrainViewer() {
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
  }

  test('a link to a missing page offers no Create page, Edit or Remove', async () => {
    enterAsBrainViewer();
    mountLink(null);
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy();
    expectNoWriteActions();
  });

  test('a wiki link to a missing page offers no Create page, Edit or Remove', async () => {
    enterAsBrainViewer();
    mountWikiLink(null, 'f3-missing');
    expect(await screen.findByText('f3-missing')).toBeTruthy();
    expectNoWriteActions();
  });
});
