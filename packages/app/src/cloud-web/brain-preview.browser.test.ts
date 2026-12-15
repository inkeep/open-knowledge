import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { PreviewBlock } from '@/components/home/preview-blocks';
import { editorTabSessionItem, folderTabId, writeEditorTabSession } from '@/editor/editor-tabs';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { cloudAccountRef, cloudBrainStorageScope } from '@/lib/storage-scope';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { brainPreviewQuery, lastOpenDocumentPath } from './brain-preview';
import { installShellClients } from './shell-data';

const brainId = '11111111-2222-4333-8444-555555555555';
const accountId = 'account-a';
const contentPath = `/v1/brains/${brainId}/documents/content`;
const secondBrainId = '66666666-7777-4888-8999-000000000000';
const mentionedUserId = 'usr_7km2xp9qa4ls';
const mentionMarkdown = `# Review\n\nHi <@${mentionedUserId}> please review`;

function stubMentionPages(
  people: (brainId: string) => Response | Promise<Response>,
  content = mentionMarkdown,
) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith('/members')) {
      return people(url.pathname.split('/')[3]);
    }
    const [, , kind, id] = url.pathname.split('/');
    if (kind === 'brains' && url.pathname === `/v1/brains/${id}`)
      return Response.json(
        cloudBrainAnswer({ brainId: id, workspaceId: 'workspace-a', alias: id }),
      );
    if (kind === 'workspaces' && url.pathname.includes('/members/'))
      return publicApiError(404, 'NOT_FOUND', 'Person not found');
    return Response.json(contentAnswer(url.searchParams.get('path') ?? '', content));
  });
}

function mentionCandidates(displayName: string) {
  return Response.json(brainMemberPage([{ userId: mentionedUserId, displayName }]));
}

function mentionClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Number.POSITIVE_INFINITY } },
  });
  onTestFinished(() => client.clear());
  return client;
}

function expectedMentionPreview(name: string): PreviewBlock[] {
  return [
    { kind: 'h1', text: 'Review' },
    { kind: 'p', text: `Hi ${name} please review` },
  ];
}

function saveTabs(
  panes: {
    id: string;
    activeTabId: string | null;
    openTabs?: string[];
    textTabIds?: string[];
  }[],
  focusedPaneId: string,
  activeDocumentPath?: string,
) {
  writeEditorTabSession(
    editorTabSessionItem(cloudBrainStorageScope(cloudAccountRef(accountId), brainId)),
    {
      updatedAt: '2026-10-28T00:00:00.000Z',
      panes: panes.map((pane) => ({
        id: pane.id,
        openTabs: pane.openTabs ?? (pane.activeTabId === null ? [] : [pane.activeTabId]),
        pinnedTabIds: [],
        ...(pane.textTabIds === undefined ? {} : { textTabIds: pane.textTabIds }),
        activeTabId: pane.activeTabId,
        size: 100 / panes.length,
      })),
      focusedPaneId,
      ...(activeDocumentPath === undefined
        ? {}
        : { activeDocumentPath: storedDocumentPath(activeDocumentPath) }),
    },
  );
}

function contentAnswer(path: string, content: string) {
  return {
    document: { ...documentMetadata(path), id: generateResourceId('document'), title: path },
    content,
    etag: '"sha256-1"',
  };
}

function stubPages(documents: Record<string, string>) {
  const asked: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url);
      const path = url.searchParams.get('path') ?? '';
      const content = documents[path];
      if (path.startsWith('__'))
        return Response.json(
          { defined: true, code: 'BAD_REQUEST', message: 'Invalid document name.' },
          { status: 400 },
        );
      return content === undefined
        ? Response.json(
            {
              defined: true,
              code: 'NOT_FOUND',
              message: 'Document not found',
              data: { resource: 'document' },
            },
            { status: 404 },
          )
        : Response.json(contentAnswer(path, content));
    }),
  );
  return asked;
}

function preview(lastPath: string | null) {
  return new QueryClient().query(
    brainPreviewQuery({
      accountId: 'u1',
      brainId,
      lastPath: lastPath === null ? null : storedDocumentPath(lastPath),
    }),
  );
}

beforeAll(() => {
  installShellClients();
});

afterEach(() => {
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('lastOpenDocumentPath', () => {
  test("is the path saved for the focused pane's active page", () => {
    saveTabs(
      [
        { id: 'left', activeTabId: 'notes/plan' },
        { id: 'right', activeTabId: 'guides/setup' },
      ],
      'right',
      'guides/setup.mdx',
    );
    expect(lastOpenDocumentPath(brainId, accountId)).toBe('guides/setup.mdx');
  });

  test('is null when the brain has no saved tabs, no saved path, or its last tab is not a page', () => {
    expect(lastOpenDocumentPath(brainId, accountId)).toBeNull();
    saveTabs([{ id: 'main', activeTabId: 'guides/setup' }], 'main');
    expect(lastOpenDocumentPath(brainId, accountId)).toBeNull();
    saveTabs([{ id: 'main', activeTabId: folderTabId('guides') }], 'main');
    expect(lastOpenDocumentPath(brainId, accountId)).toBeNull();
  });

  test('is null when the last tab was opened on a text file, even if a page now has its name', () => {
    saveTabs(
      [
        { id: 'left', activeTabId: 'notes/plan' },
        { id: 'right', activeTabId: 'guide/README', textTabIds: ['guide/README'] },
      ],
      'right',
      'guide/README.md',
    );
    expect(lastOpenDocumentPath(brainId, accountId)).toBeNull();
  });

  test('is the active page when another tab in its pane is a text file', () => {
    saveTabs(
      [
        {
          id: 'main',
          openTabs: ['guide/README', 'notes/plan'],
          activeTabId: 'notes/plan',
          textTabIds: ['guide/README'],
        },
      ],
      'main',
      'notes/plan.md',
    );
    expect(lastOpenDocumentPath(brainId, accountId)).toBe('notes/plan.md');
  });
});

describe('brainPreviewQuery', () => {
  test("resolves mention names against each card's brain", async () => {
    stubMentionPages((id) =>
      mentionCandidates(id === brainId ? 'Ada *Lovelace*' : 'Grace _Hopper_'),
    );
    const client = mentionClient();
    const [first, second] = await Promise.all(
      [brainId, secondBrainId].map((id) =>
        client.query(brainPreviewQuery({ accountId, brainId: id, lastPath: null })),
      ),
    );

    expect.soft(first).toEqual(expectedMentionPreview('Ada *Lovelace*'));
    expect.soft(second).toEqual(expectedMentionPreview('Grace _Hopper_'));
    expect(
      [first, second]
        .flat()
        .map((block) => block.text)
        .join('\n'),
    ).not.toContain('<@');
  });

  test('resolves mentions in every preview block without parsing display names as markup', async () => {
    const name = 'Ada *Lovelace* & <Team>';
    stubMentionPages(
      () => mentionCandidates(name),
      [
        `# For <@${mentionedUserId}>`,
        `## From <@${mentionedUserId}>`,
        `Hi <@${mentionedUserId}>`,
        `- Ask <@${mentionedUserId}>`,
        `- [ ] Review with <@${mentionedUserId}>`,
        `- [x] Meet <@${mentionedUserId}>`,
      ].join('\n'),
    );

    const blocks = await mentionClient().query(
      brainPreviewQuery({ accountId, brainId, lastPath: null }),
    );

    expect.soft(blocks).toEqual([
      { kind: 'h1', text: `For ${name}` },
      { kind: 'h2', text: `From ${name}` },
      { kind: 'p', text: `Hi ${name}` },
      { kind: 'li', text: `Ask ${name}` },
      { kind: 'task', text: `Review with ${name}`, done: false },
      { kind: 'task', text: `Meet ${name}`, done: true },
    ]);
    expect(blocks.map((block) => block.text).join('\n')).not.toContain('<@');
  });

  test("shows pending mention names until the brain's directory settles", async () => {
    const directory = Promise.withResolvers<Response>();
    stubMentionPages(() => directory.promise);
    const client = mentionClient();
    const options = brainPreviewQuery({ accountId, brainId, lastPath: null });
    const firstPreview = Promise.withResolvers<PreviewBlock[]>();
    const observed: string[] = [];
    const observer = new QueryObserver(client, options);
    const stop = observer.subscribe(({ data }) => {
      if (data === undefined) return;
      observed.push(...data.map((block) => block.text));
      firstPreview.resolve(data);
    });
    onTestFinished(() => {
      directory.resolve(mentionCandidates('Ada'));
      stop();
      observer.destroy();
    });
    const loading = client.query(options);

    expect.soft(await firstPreview.promise).toEqual(expectedMentionPreview('…'));
    directory.resolve(mentionCandidates('Ada'));
    expect.soft(await loading).toEqual(expectedMentionPreview('Ada'));
    expect(observed.join('\n')).not.toContain('<@');
  });

  test("shows Unknown for a person absent from the brain's directory", async () => {
    stubMentionPages(() => Response.json(brainMemberPage([])));

    await expect(
      mentionClient().query(brainPreviewQuery({ accountId, brainId, lastPath: null })),
    ).resolves.toEqual(expectedMentionPreview('Unknown user'));
  });

  test('names someone who left the workspace, whom nobody can mention any more', async () => {
    const workspaceId = 'workspace-a';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith('/members')) return Response.json(brainMemberPage([]));
      if (url.pathname === `/v1/brains/${brainId}`)
        return Response.json(cloudBrainAnswer({ brainId, workspaceId, alias: 'notes' }));
      if (url.pathname === `/v1/workspaces/${workspaceId}/members/${mentionedUserId}`)
        return Response.json({
          userId: mentionedUserId,
          name: 'Jane Doe',
          image: null,
          email: 'jane@example.com',
          role: 'member',
          status: 'removed',
          removedAt: '2026-11-01T00:00:00.000Z',
          createdAt: '2026-09-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['member_removed'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['member_removed'] },
          },
        });
      return Response.json(contentAnswer(url.searchParams.get('path') ?? '', mentionMarkdown));
    });

    await expect(
      mentionClient().query(brainPreviewQuery({ accountId, brainId, lastPath: null })),
    ).resolves.toEqual(expectedMentionPreview('Jane Doe'));
  });

  test.each([
    { code: 'UNAUTHORIZED', status: 401 },
    { code: 'FORBIDDEN', status: 403 },
  ])(
    'keeps Unknown previews successful and quiet when the directory returns $code',
    async ({ code, status }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      console.warn('[cloud-home] project preview failed', { projectId: brainId });
      expect(warn).toHaveBeenCalledWith('[cloud-home] project preview failed', {
        projectId: brainId,
      });
      warn.mockClear();
      stubMentionPages(() =>
        Response.json({ defined: false, code, message: 'Directory unavailable' }, { status }),
      );
      const client = mentionClient();
      const options = brainPreviewQuery({ accountId, brainId, lastPath: null });

      const [result] = await Promise.allSettled([client.query(options)]);

      expect.soft(result).toMatchObject({
        status: 'fulfilled',
        value: expectedMentionPreview('Unknown user'),
      });
      expect.soft(client.getQueryState(options.queryKey)).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
        isInvalidated: false,
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('keeps the document preview with Unknown names when the directory read fails', async () => {
    stubMentionPages(() =>
      Response.json(
        { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Directory unavailable' },
        { status: 500 },
      ),
    );

    const client = mentionClient();
    const options = brainPreviewQuery({ accountId, brainId, lastPath: null });
    const [result] = await Promise.allSettled([client.query(options)]);

    expect
      .soft(client.getQueryData(options.queryKey))
      .toEqual(expectedMentionPreview('Unknown user'));
    expect.soft(result).toMatchObject({
      status: 'rejected',
      reason: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(client.getQueryState(options.queryKey)).toMatchObject({
      status: 'error',
      fetchStatus: 'idle',
      isInvalidated: true,
    });
  });

  test('retains resolved names after a failed directory refetch and recovers on the next read', async () => {
    let unavailable = false;
    let displayName = 'Ada';
    const asked: string[] = [];
    stubMentionPages((id) => {
      asked.push(id);
      return unavailable
        ? Response.json(
            { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Directory unavailable' },
            { status: 500 },
          )
        : mentionCandidates(displayName);
    });
    const client = mentionClient();
    const options = brainPreviewQuery({ accountId, brainId, lastPath: null });

    expect(await client.query(options)).toEqual(expectedMentionPreview('Ada'));
    unavailable = true;
    const [refetch] = await Promise.allSettled([
      client.refetchQueries({ queryKey: options.queryKey, exact: true }, { throwOnError: true }),
    ]);

    expect(asked).toEqual([brainId, brainId]);
    expect.soft(client.getQueryData(options.queryKey)).toEqual(expectedMentionPreview('Ada'));
    expect.soft(refetch).toMatchObject({
      status: 'rejected',
      reason: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect.soft(client.getQueryState(options.queryKey)).toMatchObject({
      status: 'error',
      fetchStatus: 'idle',
      isInvalidated: true,
    });

    unavailable = false;
    displayName = 'Ada Lovelace';
    expect.soft(await client.query(options)).toEqual(expectedMentionPreview('Ada Lovelace'));
    expect.soft(asked).toEqual([brainId, brainId, brainId]);
    expect(client.getQueryState(options.queryKey)).toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      isInvalidated: false,
    });
  });

  test('accepts a successful directory refetch that removes a previously resolved person', async () => {
    let present = true;
    stubMentionPages(() =>
      present ? mentionCandidates('Ada') : Response.json(brainMemberPage([])),
    );
    const client = mentionClient();
    const options = brainPreviewQuery({ accountId, brainId, lastPath: null });

    expect(await client.query(options)).toEqual(expectedMentionPreview('Ada'));
    present = false;
    await client.refetchQueries(
      { queryKey: options.queryKey, exact: true },
      { throwOnError: true },
    );

    expect(client.getQueryData(options.queryKey)).toEqual(expectedMentionPreview('Unknown user'));
    expect(client.getQueryState(options.queryKey)).toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      isInvalidated: false,
    });
  });

  test("reads the last open page through the account's brain route, without listing", async () => {
    const asked = stubPages({ 'notes/plan.md': '# Plan\n\nShip it.', 'README.md': '# Handbook' });

    await expect(preview('notes/plan.md')).resolves.toEqual([
      { kind: 'h1', text: 'Plan' },
      { kind: 'p', text: 'Ship it.' },
    ]);
    expect(asked.map((url) => [url.origin, url.pathname, url.searchParams.get('path')])).toEqual([
      [window.location.origin, contentPath, 'notes/plan.md'],
    ]);
  });

  test('reads a saved .mdx page once, at its saved path', async () => {
    const asked = stubPages({ 'guides/setup.mdx': '# Setup', 'README.md': '# Handbook' });

    await expect(preview('guides/setup.mdx')).resolves.toEqual([{ kind: 'h1', text: 'Setup' }]);
    expect(asked.map((url) => url.searchParams.get('path'))).toEqual(['guides/setup.mdx']);
  });

  test('falls back to exactly README.md when the last open page is gone', async () => {
    const asked = stubPages({ 'README.md': '# Handbook', 'README.mdx': '# Other' });

    await expect(preview('notes/deleted.md')).resolves.toEqual([{ kind: 'h1', text: 'Handbook' }]);
    expect(asked.map((url) => url.searchParams.get('path'))).toEqual([
      'notes/deleted.md',
      'README.md',
    ]);
  });

  test('has no preview when the brain only has README.mdx', async () => {
    const asked = stubPages({ 'README.mdx': '# Handbook' });

    await expect(preview(null)).resolves.toEqual([]);
    expect(asked.map((url) => url.searchParams.get('path'))).toEqual(['README.md']);
  });

  test('reads only the README when nothing was opened in this browser', async () => {
    const asked = stubPages({ 'README.md': '# Handbook' });

    await expect(preview(null)).resolves.toEqual([{ kind: 'h1', text: 'Handbook' }]);
    expect(asked.map((url) => [url.origin, url.pathname, url.searchParams.get('path')])).toEqual([
      [window.location.origin, contentPath, 'README.md'],
    ]);
  });

  test('falls back to the README when the last open document is not a Markdown page', async () => {
    stubPages({ 'settings.yaml': 'theme: dark', 'README.md': '# Handbook' });
    await expect(preview('settings.yaml')).resolves.toEqual([{ kind: 'h1', text: 'Handbook' }]);
  });

  test('falls back to the README when the server refuses the last open name', async () => {
    stubPages({ 'README.md': '# Handbook' });
    await expect(preview('__reserved__/page.md')).resolves.toEqual([
      { kind: 'h1', text: 'Handbook' },
    ]);
  });

  test('falls back to the README when the last open page is too large to open', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).searchParams.get(
        'path',
      );
      if (path === 'README.md') return Response.json(contentAnswer(path, '# Handbook'));
      return Response.json(
        {
          defined: true,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'The document is too large to open.',
          data: {
            type: 'urn:openknowledge:error:payload-too-large',
            reason: 'too_large',
            committed: false,
            retryable: false,
          },
        },
        { status: 413 },
      );
    });
    await expect(preview('notes/huge.md')).resolves.toEqual([{ kind: 'h1', text: 'Handbook' }]);
  });

  test('reports a missing brain instead of treating it as a missing page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        asked.push(
          new URL(String(input instanceof Request ? input.url : input)).searchParams.get('path') ??
            '',
        );
        return Response.json(
          {
            defined: true,
            code: 'NOT_FOUND',
            message: 'Project not found',
            data: { resource: 'brain' },
          },
          { status: 404 },
        );
      }),
    );

    await expect(preview('notes/plan.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(asked).toEqual(['notes/plan.md']);
    expect(warn).toHaveBeenCalledWith(
      '[cloud-home] project preview failed',
      expect.objectContaining({ projectId: brainId }),
    );
  });

  test('has no preview when neither page exists', async () => {
    stubPages({});
    await expect(preview('notes/deleted.md')).resolves.toEqual([]);
  });

  test('leaves the card without a preview when the browser has no account session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { defined: false, code: 'UNAUTHORIZED', message: 'Sign in' },
          { status: 401 },
        ),
      ),
    );

    await expect(preview(null)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(warn).not.toHaveBeenCalled();
  });

  test('reports an unexpected failure with the brain it was for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Boom' },
          { status: 500 },
        ),
      ),
    );

    await expect(preview(null)).rejects.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      '[cloud-home] project preview failed',
      expect.objectContaining({ projectId: brainId }),
    );
  });

  test('loads while Query reads the browser as offline, since that reading can be wrong', async () => {
    const asked = stubPages({ 'README.md': '# Handbook' });
    onlineManager.setOnline(false);
    const client = new QueryClient();
    const options = brainPreviewQuery({
      accountId: 'u1',
      brainId,
      lastPath: null,
    });

    const loading = client.query(options);
    expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe('fetching');
    await expect(loading).resolves.toEqual([{ kind: 'h1', text: 'Handbook' }]);
    expect(asked.map((url) => url.searchParams.get('path'))).toEqual(['README.md']);
  });
});
