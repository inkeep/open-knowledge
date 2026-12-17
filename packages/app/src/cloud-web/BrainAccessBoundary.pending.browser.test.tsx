import {
  brainCapabilities,
  can,
  readBrainCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Input } from '@/components/ui/input';
import { brainAdmissionAllowed } from '@/lib/brain-admission';
import { getBrowserBrainAccess, getBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainDataPath, getBrainScopeGeneration, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { useResourceQuery } from '@/lib/data/resource';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { shareBrain } from '@/lib/share/share-reads';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import { type BrainAccessClassification, pendingBrainAccess } from './brain-access';

vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => null }));

const brainId = '11111111-2222-4333-8444-555555555555';
const workspaceId = '33333333-2222-4333-8444-555555555555';
const account = { id: 'creator', name: 'Creator', email: 'creator@example.test', image: null };
const pending = pendingBrainAccess(
  {
    brainId,
    workspaceId,
    workspaceAlias: 'team',
    alias: 'roadmap',
    name: 'Roadmap',
    createdAt: Date.UTC(2026, 10, 14),
    phase: 'accepted',
    wroteAt: null,
  },
  account,
  'skipped',
);
const ready: BrainAccessClassification = {
  kind: 'member',
  principalId: account.id,
  brain: {
    id: brainId,
    workspaceId,
    name: 'Roadmap',
    alias: 'roadmap',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
  },
};

const unmounts: (() => void)[] = [];
let mounts: number[];
let configReads: string[];

function Writing() {
  useEffect(() => {
    mounts.push(getBrainScopeGeneration());
  }, []);
  return <Input aria-label="Draft" />;
}

function App({ access }: { access: BrainAccessClassification }) {
  return (
    <BrainAccessBoundary access={access} brainPath="/team/roadmap">
      {() => <Writing />}
    </BrainAccessBoundary>
  );
}

beforeEach(() => {
  resetPageAccountForTests();
  bindPageAccount(account.id);
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  switchBrainScope({ brainPath: '/team/roadmap' });
  mounts = [];
  configReads = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    configReads.push(new URL(String(input), location.origin).pathname);
    return new Response(null, { status: 503 });
  });
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  queryClient.clear();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

test('a Brain still being set up opens for writing in its own project scope, with collaboration held', async () => {
  const view = renderWithI18n(<App access={pending} />);
  unmounts.push(() => view.unmount());

  await screen.findByRole('textbox', { name: 'Draft' });

  expect(getBrowserBrainId()).toBe(brainId);
  expect(getBrainDataPath()).toBe(`/brains/${brainId}`);
  expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });
  expect(brainAdmissionAllowed()).toBe(false);
  expect(configReads).toEqual([]);
});

test('when the Brain is ready, the same surface stays mounted and keeps what is being typed', async () => {
  const view = renderWithI18n(<App access={pending} />);
  unmounts.push(() => view.unmount());
  const draft = await screen.findByRole('textbox', { name: 'Draft' });
  await userEvent.click(draft);
  await userEvent.keyboard('Written before setup finished');

  view.rerender(<App access={ready} />);
  await userEvent.keyboard(', and after it');

  await waitFor(() => expect(brainAdmissionAllowed()).toBe(true));
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('Written before setup finished, and after it');
  expect(document.activeElement).toBe(draft);
  expect(mounts).toHaveLength(1);
  expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });
  await waitFor(() =>
    expect(
      configReads.some((path) =>
        /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(path),
      ),
    ).toBe(true),
  );
});

function CommentPermission() {
  const read = useResourceQuery(shareBrain, {});
  if (read.data === undefined) return <p>Unread</p>;
  return (
    <p>
      {can(readBrainCapabilities(read.data.capabilities), 'comment')
        ? 'May comment'
        : 'May not comment'}
    </p>
  );
}

function PermissionApp({ access }: { access: BrainAccessClassification }) {
  return (
    <BrainAccessBoundary access={access} brainPath="/team/roadmap">
      {() => <CommentPermission />}
    </BrainAccessBoundary>
  );
}

test('when the Brain is ready, the permissions its setup answered for count for nothing until they are read again', async () => {
  let brainReady = false;
  const { promise: readyAnswer, resolve: releaseReadyAnswer } = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path !== `/v1/brains/${brainId}`) return new Response(null, { status: 503 });
    const answeredReady = brainReady;
    if (answeredReady) await readyAnswer;
    return Response.json({
      kind: 'cloud',
      id: brainId,
      workspaceId,
      name: 'Roadmap',
      alias: 'roadmap',
      description: '',
      audience: 'team',
      status: answeredReady ? 'ready' : 'pending',
      origin: null,
      url: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...(answeredReady
        ? brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false })
        : brainCapabilities({ kind: 'setting_up' })),
    });
  });
  const view = renderWithI18n(<PermissionApp access={pending} />);
  unmounts.push(() => view.unmount());
  await screen.findByText('May not comment');

  brainReady = true;
  view.rerender(<PermissionApp access={ready} />);

  expect(await screen.findByText('Unread')).toBeVisible();
  releaseReadyAnswer();
  expect(await screen.findByText('May comment')).toBeVisible();
});
