import { sharedExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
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
import type { FileLink } from '@/cloud-web/use-file-link-access';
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
  pageLinks: new Map<string, FileLink[] | undefined>(),
  staleListing: false,
  listed: vi.fn(),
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
      if (url.pathname === '/v1/brains/11111111-2222-4333-8444-555555555555/links/forward') {
        const path = url.searchParams.get('path') ?? '';
        server.listed(path);
        if (server.gateway)
          return new Response('<html><body>Not Found</body></html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        if (server.unavailable)
          return Response.json(
            { defined: true, code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
            { status: 503 },
          );
        if (path !== 'f-shared.md')
          return Response.json(
            { defined: true, code: 'NOT_FOUND', message: 'Brain not found' },
            { status: 404 },
          );
        return Response.json({
          items: [...server.pageLinks.keys()]
            .filter((linked) => server.staleListing || server.sharedFiles.has(linked))
            .toSorted()
            .map((linked) => {
              const { id, title } = documentItem(linked);
              return {
                kind: 'document',
                target: linked,
                id,
                path: linked,
                title,
                anchor: null,
                ...(url.searchParams.get('includeSourceLinks') === 'true'
                  ? { sourceLinks: server.pageLinks.get(linked) }
                  : {}),
              };
            }),
          nextCursor: null,
        });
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
        links: { forward: { list: client.brains.links.forward.list } },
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
      path: storedDocumentPath('f-shared.md'),
      docName: 'f-shared.md',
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
      path: storedDocumentPath('f-shared.md'),
      docName: 'f-shared.md',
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
  server.pageLinks.clear();
  server.staleListing = false;
  server.listed.mockReset();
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
        sourceDocName="f-shared.md"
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

function sharedPageLinksTo(
  path: string,
  { shared, wiki, href }: { shared: boolean; wiki?: string; href?: string },
) {
  server.pageLinks.set(path, [
    wiki === undefined ? { form: 'markdown', text: href ?? path } : { form: 'wiki', text: wiki },
  ]);
  if (shared) server.sharedFiles.add(path);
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

  test('a link to a page they cannot open says so, offers no write actions and never asks for the page', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: false });
    mountLink(access);
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.listed.mock.calls).toEqual([['f-shared.md']]);
    expect(server.lookup).not.toHaveBeenCalled();
    expectNoWriteActions();
    expect(screen.queryByText('Page not found')).toBeNull();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
  });

  test('a link to another page shared with them opens it after one lookup of its exact path', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    mountLink(access);
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
    expect(server.lookup.mock.calls).toEqual([['f2-linked.md']]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a link whose check fails for a moment says so and opens after Try again', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    server.unavailable = true;
    mountLink(access);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    expect(server.lookup).not.toHaveBeenCalled();
    server.unavailable = false;
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
  });

  test('a link whose page lookup fails for a moment says so and opens after Try again', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
    server.unavailablePaths.add('f2-linked.md');
    mountLink(access);
    expect(await screen.findByText("Couldn't check this link.")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'f2-linked' })).toBeNull();
    server.unavailablePaths.clear();
    (await screen.findByRole('button', { name: 'Try again' })).click();
    const link = await screen.findByRole('link', { name: 'f2-linked' });
    expect(link.getAttribute('href')).toBe('#/f2-linked.md');
    expect(server.listed).toHaveBeenCalledTimes(1);
  });

  test('a wiki link whose check fails for a moment says so and opens after Try again', async () => {
    sharedPageLinksTo('f4-second.mdx', { wiki: 'f4-second', shared: true });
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
    sharedPageLinksTo('f2-linked.md', { shared: true });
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
    expect(server.listed).not.toHaveBeenCalled();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a wiki link to an md page shared with them opens it after one lookup of its exact path', async () => {
    sharedPageLinksTo('f3-first.md', { wiki: 'f3-first', shared: true });
    mountWikiLink(access, 'f3-first');
    const link = await screen.findByRole('link', { name: 'f3-first' });
    expect(link.getAttribute('href')).toBe('#/f3-first.md');
    expect(server.listed.mock.calls).toEqual([['f-shared.md']]);
    expect(server.lookup.mock.calls).toEqual([['f3-first.md']]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a wiki link to an mdx page shared with them opens it after one lookup of its exact path', async () => {
    sharedPageLinksTo('f4-second.mdx', { wiki: 'f4-second', shared: true });
    mountWikiLink(access, 'f4-second');
    const link = await screen.findByRole('link', { name: 'f4-second' });
    expect(link.getAttribute('href')).toBe('#/f4-second.mdx');
    expect(server.lookup.mock.calls).toEqual([['f4-second.mdx']]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expectNoWriteActions();
  });

  test('a wiki link to a private page never opens a different shared link with the same basename', async () => {
    sharedPageLinksTo('a/plan.md', { wiki: 'plan', shared: false });
    sharedPageLinksTo('b/plan.md', { wiki: 'b/plan', shared: true });
    mountWikiLink(access, 'plan');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a shared destination without a matching reference is not enough to open a link', async () => {
    server.pageLinks.set('f2-linked.md', undefined);
    server.sharedFiles.add('f2-linked.md');
    mountLink(access);
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a wiki link that names a page in another folder by its title opens the page the server resolved', async () => {
    sharedPageLinksTo('guides/f10-setup.md', { wiki: 'f10-setup', shared: true });
    mountWikiLink(access, 'f10-setup');
    const link = await screen.findByRole('link', { name: 'f10-setup' });
    expect(link.getAttribute('href')).toBe('#/guides/f10-setup.md');
    expect(server.lookup.mock.calls).toEqual([['guides/f10-setup.md']]);
  });

  test('a wiki link opens the page the server resolved, not a same-named page it did not', async () => {
    sharedPageLinksTo('f5-both.mdx', { wiki: 'f5-both', shared: true });
    server.sharedFiles.add('f5-both.md');
    mountWikiLink(access, 'f5-both');
    const link = await screen.findByRole('link', { name: 'f5-both' });
    expect(link.getAttribute('href')).toBe('#/f5-both.mdx');
    expect(server.lookup.mock.calls).toEqual([['f5-both.mdx']]);
  });

  test('a wiki link to a page they cannot open and one to no page at all get the same refusal without asking for any page', async () => {
    sharedPageLinksTo('f3-unrelated.md', { wiki: 'f3-unrelated', shared: false });
    mountWikiLink(access, 'f3-unrelated');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expectNoWriteActions();
    const hidden = screen.getByRole('dialog').textContent?.replaceAll('f3-unrelated', 'LINK');
    cleanup();
    mountWikiLink(access, 'f3-nowhere');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expectNoWriteActions();
    expect(screen.getByRole('dialog').textContent?.replaceAll('f3-nowhere', 'LINK')).toBe(hidden);
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a page the list of links still names but they can no longer open is refused by its lookup', async () => {
    sharedPageLinksTo('f6-stale.md', { wiki: 'f6-stale', shared: false });
    server.staleListing = true;
    mountWikiLink(access, 'f6-stale');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup.mock.calls).toEqual([['f6-stale.md']]);
    expect(screen.queryByRole('link', { name: 'f6-stale' })).toBeNull();
  });

  test('a link the editor wrote with .md to an mdx page opens the mdx page', async () => {
    sharedPageLinksTo('f7-guide.mdx', { href: './f7-guide.md', shared: true });
    mountLink(access, './f7-guide.md');
    const link = await screen.findByRole('link', { name: 'f7-guide' });
    expect(link.getAttribute('href')).toBe('#/f7-guide.mdx');
    expect(server.lookup.mock.calls).toEqual([['f7-guide.mdx']]);
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
  });

  test('a wiki link to a text document opens it at its full file name', async () => {
    sharedPageLinksTo('Makefile', { wiki: 'Makefile', shared: true });
    mountWikiLink(access, 'Makefile');
    const link = await screen.findByRole('link', { name: 'Makefile' });
    expect(link.getAttribute('href')).toBe('#/Makefile');
  });

  test('a wiki link whose text is the full path opens the page at that path and asks for no other', async () => {
    sharedPageLinksTo('notes/f8-beta.md', { wiki: 'notes/f8-beta.md', shared: true });
    server.sharedFiles.add('notes/f8-beta.md.md');
    server.sharedFiles.add('notes/f8-beta.mdx');
    mountWikiLink(access, 'notes/f8-beta.md');
    const link = await screen.findByRole('link', { name: 'notes/f8-beta.md' });
    expect(link.getAttribute('href')).toBe('#/notes/f8-beta.md');
    expect(server.lookup.mock.calls).toEqual([['notes/f8-beta.md']]);
  });

  test('a wiki link ending in .md.md is not the page one .md shorter', async () => {
    sharedPageLinksTo('f8-beta.md', { wiki: 'f8-beta.md', shared: true });
    mountWikiLink(access, 'f8-beta.md.md');
    expect(await screen.findByText("You don't have access to this page.")).toBeTruthy();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a wiki link ending in .md opens the mdx page the server resolved it to', async () => {
    sharedPageLinksTo('f9-gamma.mdx', { wiki: 'f9-gamma.md', shared: true });
    mountWikiLink(access, 'f9-gamma.md');
    const link = await screen.findByRole('link', { name: 'f9-gamma.md' });
    expect(link.getAttribute('href')).toBe('#/f9-gamma.mdx');
    expect(server.lookup.mock.calls).toEqual([['f9-gamma.mdx']]);
  });

  test('a wiki link naming the shared file by its full path resolves without asking the server', async () => {
    mountWikiLink(access, 'f-shared.md');
    expect(await screen.findByRole('dialog', { name: 'Wiki link: f-shared.md' })).toBeTruthy();
    expect(screen.queryByText("You don't have access to this page.")).toBeNull();
    expect(server.listed).not.toHaveBeenCalled();
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a wiki link naming the shared file without its extension opens the shared file without a lookup', async () => {
    sharedPageLinksTo('f-shared.md', { wiki: 'f-shared', shared: true });
    mountWikiLink(access, 'f-shared');
    const link = await screen.findByRole('link', { name: 'f-shared' });
    expect(link.getAttribute('href')).toBe('#/f-shared.md');
    expect(server.lookup).not.toHaveBeenCalled();
  });

  test('a revoked link stays refused when a later check fails for a moment', async () => {
    sharedPageLinksTo('f2-linked.md', { shared: true });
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
    sharedPageLinksTo('f2-linked.md', { shared: true });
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
