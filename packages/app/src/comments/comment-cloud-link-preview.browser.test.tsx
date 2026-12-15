import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  cancelPageAccountSignOut,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentMessageText } from './comment-message-parts';

afterEach(() => {
  cleanup();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  vi.unstubAllGlobals();
});

function comment(path: string, active = true) {
  return (
    <TooltipProvider delay={0}>
      <CommentMessageText
        draft={{ body: `[Open linked page](${pageCloudServer()}${path})`, mentions: [] }}
        resolvedMentions={[]}
        resolvedDocuments={[]}
        pending={false}
        active={active}
      />
    </TooltipProvider>
  );
}

function documentItem(path: string) {
  return { ...documentMetadata(path), id: generateResourceId('document') };
}

function documentAnswer(path: string, content: string) {
  return Response.json({ document: documentItem(path), content, etag: '"sha256-1"' });
}

function fileNotFound() {
  return Response.json(
    { defined: true, code: 'NOT_FOUND', message: 'File not found' },
    { status: 404 },
  );
}

function serveFiles(
  read: (brain: string, path: string, signal: AbortSignal) => Response | Promise<Response>,
) {
  const origin = pageCloudServer();
  installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
  bindPageAccount('file-guest');
  const beneath = globalThis.fetch;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/v1/')) return beneath(input, init);
    requests.push(url.pathname);
    const match = /^\/v1\/workspaces\/studio\/brains\/([^/]+)\/documents\/content$/.exec(
      url.pathname,
    );
    const path = url.searchParams.get('path');
    if (
      url.origin !== origin ||
      !match?.[1] ||
      !path ||
      request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) !== 'file-guest'
    )
      return fileNotFound();
    return read(match[1], path, request.signal);
  });
  return requests;
}

const link = () => page.getByRole('link', { name: 'Open linked page' });
const tooltip = () => page.getByRole('tooltip');

test('a file-only viewer can preview a Studio page in an active comment', async () => {
  const name = '.claude/skills/triage/SKILL';
  const requests = serveFiles((brain, path) =>
    brain === 'destination' && path === `${name}.md`
      ? documentAnswer(path, '# Triage\n\n## Checks\n\nRead the support request.')
      : fileNotFound(),
  );
  const path = `/studio/destination/~/skills/${name}#checks`;
  renderWithI18n(comment(path));
  await userEvent.hover(link());
  await expect
    .element(page.getByText('Checks Read the support request.', { exact: true }))
    .toBeVisible();
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
  expect(requests).toEqual([
    '/v1/workspaces/studio/brains/destination/documents/content',
    '/v1/workspaces/studio/brains/destination/documents/content',
  ]);
});

test('a file-only viewer previews an MDX page at its exact path', async () => {
  const requests = serveFiles((brain, path) =>
    brain === 'destination' && path === 'notes/deck.mdx'
      ? documentAnswer(path, '# Deck\n\nShip the release notes.')
      : fileNotFound(),
  );
  renderWithI18n(comment('/studio/destination/~/notes/deck.mdx'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Ship the release notes.', { exact: true })).toBeVisible();
  expect(requests).toEqual(['/v1/workspaces/studio/brains/destination/documents/content']);
});

test('each brain previews its own page and a revoked share never reuses the previous excerpt', async () => {
  const revoked = Promise.withResolvers<Response>();
  let rechecking = false;
  const requests = serveFiles((brain, name) =>
    rechecking
      ? revoked.promise
      : documentAnswer(
          name,
          brain === 'source' ? 'Draft the announcement.' : 'Confirm the release.',
        ),
  );
  switchBrainScope({ brainPath: '/studio/source' });
  const current = '/studio/source/~/guides/launch.md';
  const other = '/studio/destination/~/guides/launch.md';
  const view = renderWithI18n(comment(current));
  await userEvent.hover(link());
  await expect.element(page.getByText('Draft the announcement.')).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await expect.element(tooltip()).not.toBeInTheDocument();
  view.rerender(comment(other));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await expect.element(tooltip()).not.toBeInTheDocument();
  rechecking = true;
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(tooltip().elements()).toHaveLength(0);
  revoked.resolve(fileNotFound());
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(tooltip().elements()).toHaveLength(0);
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + other);
});

test.each(['a tab return', 'a reconnect'] as const)(
  '%s keeps the open preview without reading the page again',
  async (event) => {
    const second = Promise.withResolvers<Response>();
    onTestFinished(() => {
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
      second.resolve(fileNotFound());
    });
    const requests = serveFiles((_brain, name) =>
      requests.length === 1 ? documentAnswer(name, 'Confirm the release.') : second.promise,
    );
    renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
    await userEvent.hover(link());
    await expect.element(page.getByText('Confirm the release.')).toBeVisible();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await act(async () => {
      if (event === 'a tab return') {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      } else {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
    });
    expect(queryClient.isFetching()).toBe(0);
    expect(requests).toHaveLength(1);
    expect(page.getByText('Confirm the release.').elements()).toHaveLength(1);
  },
);

test("a preview still reads the linked page while the source brain's connection is offline", async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'Confirm the release.'));
  onlineManager.setOnline(false);
  expect(onlineManager.isOnline()).toBe(false);
  renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toEqual(['/v1/workspaces/studio/brains/destination/documents/content']);
});

test.each(['sign-out', 'brain switch', 'inactive comment'] as const)(
  'a late reply after %s stays off the page',
  async (leaving) => {
    const pending = Promise.withResolvers<Response>();
    const requests = serveFiles(() => pending.promise);
    const path = '/studio/destination/~/guides/launch.md';
    const view = renderWithI18n(comment(path));
    await userEvent.hover(link());
    await waitFor(() => expect(requests).toHaveLength(1));
    act(() => {
      if (leaving === 'sign-out') endPageAccountSession();
      if (leaving === 'brain switch') switchBrainScope({ brainPath: '/studio/another' });
      if (leaving === 'inactive comment') view.rerender(comment(path, false));
    });
    pending.resolve(documentAnswer('guides/launch.md', 'Private excerpt.'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
    expect(tooltip().elements()).toHaveLength(0);
  },
);

test('a preview closed by a sign-out that is then cancelled waits for a new hover before reading the page again', async () => {
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'Confirm the release.'));
  renderWithI18n(comment('/studio/destination/~/guides/launch.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toHaveLength(1);
  act(() => {
    beginPageAccountSignOut();
  });
  await expect.element(tooltip()).not.toBeInTheDocument();
  await commands.parkPointerOutsideViewport();
  act(() => {
    cancelPageAccountSignOut();
  });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests).toHaveLength(1);
  expect(tooltip().elements()).toHaveLength(0);
  await userEvent.hover(link());
  await expect.element(page.getByText('Confirm the release.')).toBeVisible();
  expect(requests).toHaveLength(2);
});

test.each(['missing', 'text file'] as const)('%s keeps the ordinary comment link', async (kind) => {
  const requests = serveFiles((_brain, name) =>
    kind === 'missing' ? fileNotFound() : documentAnswer(name, 'print("hello")'),
  );
  const path =
    kind === 'missing' ? '/studio/destination/~/missing.md' : '/studio/destination/~/script.py';
  renderWithI18n(comment(path));
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(1));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(tooltip().elements()).toHaveLength(0);
  await expect.element(link()).toHaveAttribute('href', pageCloudServer() + path);
});

test('a signed-out reader and an inactive comment keep the link without reading the target', async () => {
  const requests = serveFiles((_brain, name) => documentAnswer(name, 'A freshly authorized page.'));
  resetPageAccountForTests();
  const path = '/studio/destination/~/guide.md';
  const view = renderWithI18n(comment(path));
  await userEvent.hover(link());
  await commands.parkPointerOutsideViewport();
  expect(requests).toHaveLength(0);
  view.rerender(comment(path, false));
  act(() => {
    bindPageAccount('file-guest');
  });
  await userEvent.hover(link());
  await commands.parkPointerOutsideViewport();
  expect(requests).toHaveLength(0);
  view.rerender(comment(path));
  await userEvent.hover(link());
  await expect.element(page.getByText('A freshly authorized page.')).toBeVisible();
});

test('a late reply for the old link cannot replace the newly hovered page', async () => {
  const older = Promise.withResolvers<Response>();
  const oldReads: AbortSignal[] = [];
  const requests = serveFiles((brain, name, signal) => {
    if (brain !== 'old') return documentAnswer(name, 'The new destination.');
    oldReads.push(signal);
    return older.promise;
  });
  const view = renderWithI18n(comment('/studio/old/~/overview.md'));
  await userEvent.hover(link());
  await waitFor(() => expect(requests).toHaveLength(1));
  await commands.parkPointerOutsideViewport();
  view.rerender(comment('/studio/new/~/overview.md'));
  await userEvent.hover(link());
  await expect.element(page.getByText('The new destination.')).toBeVisible();
  expect(oldReads).toHaveLength(1);
  await expect.poll(() => oldReads[0]?.aborted).toBe(true);
  await act(async () => {
    older.resolve(documentAnswer('overview.md', 'The old destination.'));
    await older.promise;
  });
  await expect.element(page.getByText('The new destination.')).toBeVisible();
  expect(page.getByText('The old destination.').elements()).toHaveLength(0);
});

test('an answer this build cannot read keeps the link and reports the unreadable answer', async () => {
  const reported = Promise.withResolvers<void>();
  const unreadable = vi.fn(() => reported.resolve());
  const stop = subscribeUnreadablePublicApiAnswers(unreadable);
  onTestFinished(stop);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const missingRead = Promise.withResolvers<void>();
  const requests = serveFiles((brain) => {
    if (brain === 'broken')
      return Response.json({ document: documentItem('overview.md'), etag: '"sha256-1"' });
    missingRead.resolve();
    return fileNotFound();
  });
  const view = renderWithI18n(comment('/studio/broken/~/overview.md'));
  await userEvent.hover(link());
  await reported.promise;
  expect(unreadable).toHaveBeenCalledTimes(1);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(tooltip().elements()).toHaveLength(0);
  await commands.parkPointerOutsideViewport();
  view.rerender(comment('/studio/missing/~/overview.md'));
  await userEvent.hover(link());
  await missingRead.promise;
  expect(requests).toHaveLength(2);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(unreadable).toHaveBeenCalledTimes(1);
  await expect.element(link()).toBeVisible();
});
