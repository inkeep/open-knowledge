import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import { type BrainAccessClassification, pendingBrainAccess } from './brain-access';

vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => null }));

const WORKSPACE = {
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Team',
  alias: 'team',
};
const ROADMAP = {
  brainId: '11111111-2222-4333-8444-555555555555',
  workspaceId: WORKSPACE.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const LAUNCH = {
  brainId: '22222222-2222-4333-8444-555555555555',
  workspaceId: WORKSPACE.workspaceId,
  name: 'Launch',
  alias: 'launch',
};

function member(brain: typeof ROADMAP): BrainAccessClassification {
  return {
    kind: 'member',
    principalId: SETTINGS_API_ACCOUNT.userId,
    brain: {
      id: brain.brainId,
      workspaceId: brain.workspaceId,
      name: brain.name,
      alias: brain.alias,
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
}

const settingUp = pendingBrainAccess(
  {
    brainId: ROADMAP.brainId,
    workspaceId: WORKSPACE.workspaceId,
    workspaceAlias: WORKSPACE.alias,
    alias: ROADMAP.alias,
    name: ROADMAP.name,
    createdAt: Date.UTC(2026, 10, 14),
    audience: 'team',
    phase: 'accepted',
    wroteAt: null,
  },
  {
    userId: SETTINGS_API_ACCOUNT.userId,
    name: SETTINGS_API_ACCOUNT.name,
    email: SETTINGS_API_ACCOUNT.email,
    image: null,
  },
  'skipped',
);

const unmounts: (() => void)[] = [];
let fake: SettingsApiFake;

function Entry({ access, brain }: { access: BrainAccessClassification; brain: typeof ROADMAP }) {
  return (
    <BrainAccessBoundary access={access} brainPath={`/${WORKSPACE.alias}/${brain.alias}`}>
      {(shown) => <output>{`${brain.name} shown as ${shown.kind}`}</output>}
    </BrainAccessBoundary>
  );
}

function visitedBrains(): string[] {
  return fake.requests
    .filter((request) => request.operation === 'me.brains.markOpened')
    .map((request) => request.params.brainId ?? '');
}

beforeEach(() => {
  resetPageAccountForTests();
  bindPageAccount(SETTINGS_API_ACCOUNT.userId);
  switchBrainScope({ brainPath: `/${WORKSPACE.alias}/${ROADMAP.alias}` });
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  fake = installSettingsApi({ workspaces: [WORKSPACE], brains: [ROADMAP, LAUNCH] });
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  fake.uninstall();
  vi.unstubAllGlobals();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

test('a brain shown while it is still being set up records no visit, as the next brain to show records its own', async () => {
  const view = renderWithI18n(<Entry access={settingUp} brain={ROADMAP} />);
  unmounts.push(() => view.unmount());
  await screen.findByText('Roadmap shown as pending');

  view.rerender(<Entry access={member(LAUNCH)} brain={LAUNCH} />);
  await screen.findByText('Launch shown as member');

  await vi.waitFor(() => expect(visitedBrains()).toEqual([LAUNCH.brainId]));
});

test('a brain being set up records one visit when it turns member in the same mount, and a re-render or a fresh answer with that membership records no more, while the next brain records its own', async () => {
  const view = renderWithI18n(<Entry access={settingUp} brain={ROADMAP} />);
  unmounts.push(() => view.unmount());
  await screen.findByText('Roadmap shown as pending');

  const ready = member(ROADMAP);
  view.rerender(<Entry access={ready} brain={ROADMAP} />);
  await screen.findByText('Roadmap shown as member');
  await vi.waitFor(() => expect(visitedBrains()).toEqual([ROADMAP.brainId]));
  view.rerender(<Entry access={ready} brain={ROADMAP} />);
  view.rerender(<Entry access={member(ROADMAP)} brain={ROADMAP} />);

  view.rerender(<Entry access={member(LAUNCH)} brain={LAUNCH} />);
  await screen.findByText('Launch shown as member');
  await vi.waitFor(() => expect(visitedBrains()).toEqual([ROADMAP.brainId, LAUNCH.brainId]));
});
