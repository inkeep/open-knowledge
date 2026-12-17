import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { DocumentShare } from '@/components/share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  type FakeRole,
  fakeShareApi,
  SARAH,
} from '@/components/share/share-api.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import type { BrainAccessClassification } from './brain-access';

vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => null }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal: { id: SARAH.userId } }),
}));

type Member = Extract<BrainAccessClassification, { kind: 'member' }>;

function memberAs(role: Exclude<FakeRole, 'guest'>): Member {
  return {
    kind: 'member',
    principalId: SARAH.userId,
    brain: {
      id: BRAIN_ID,
      workspaceId: 'ws_inkeep',
      name: 'product-specs',
      alias: 'product-specs',
      description: '',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      audience: 'restricted',
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role, workspaceReadOnly: false }),
    },
  };
}

function serverAnswering(role: Exclude<FakeRole, 'guest'>) {
  return fakeShareApi({
    role,
    audience: 'restricted',
    access: [{ ...SARAH, role, accessFrom: 'brain' }],
  });
}

const document = new Y.Doc();
document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
const provider = { document } as unknown as HocuspocusProvider;

function Page({ access }: { access: Member }) {
  return (
    <>
      <BannerToaster />
      <BrainAccessBoundary access={access} brainPath={BRAIN_PATH}>
        {() => (
          <PublishSiteProvider>
            <DocumentShare documentPath="launch-plan" provider={provider} />
          </PublishSiteProvider>
        )}
      </BrainAccessBoundary>
    </>
  );
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  queryClient.clear();
  resetPageAccountForTests();
  bindPageAccount(SARAH.userId);
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  switchBrainScope({ brainPath: BRAIN_PATH });
});

afterEach(async () => {
  await closeBannerToasts();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
});

test('Share is no longer offered once the page learns its Editor became a Viewer', async () => {
  let server = serverAnswering('editor');
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    server.fetch(input, init),
  );
  const view = renderWithI18n(<Page access={memberAs('editor')} />);
  await screen.findByTestId('share-control');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  server = serverAnswering('viewer');
  view.rerender(<Page access={memberAs('viewer')} />);

  await screen.findByText('Your brain access changed. You can view this brain.');
  await waitFor(() => expect(screen.queryByTestId('share-control')).toBeNull());
  view.unmount();
});

test('a page access check that answers the same brain record asks for nothing more', async () => {
  const server = serverAnswering('editor');
  vi.stubGlobal('fetch', server.fetch);
  const view = renderWithI18n(<Page access={memberAs('editor')} />);
  await screen.findByTestId('share-control');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const asked = [...server.requests];

  view.rerender(<Page access={memberAs('editor')} />);

  await screen.findByTestId('share-control');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(server.requests).toEqual(asked);
  view.unmount();
});

test('a changed brain record asks again for both reads Share takes it from', async () => {
  const server = serverAnswering('editor');
  vi.stubGlobal('fetch', server.fetch);
  const editor = memberAs('editor');
  const view = renderWithI18n(<Page access={editor} />);
  await screen.findByTestId('share-control');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const before = server.requests.length;

  view.rerender(<Page access={{ ...editor, brain: { ...editor.brain, audience: 'team' } }} />);

  await waitFor(() => {
    const asked = server.requests.slice(before);
    expect(asked.filter((request) => request.endsWith(`/v1/brains/${BRAIN_ID}`))).toHaveLength(1);
    expect(
      asked.filter((request) => request.endsWith(`/documents/${DOCUMENT_ID}/access`)),
    ).toHaveLength(1);
  });
  view.unmount();
});
