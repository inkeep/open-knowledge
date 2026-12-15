import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  keepPageWhenAccountSessionEnds,
  registerBrainSessionRecovery,
  reportBrainSessionEnded,
  useAccountSessionEnded,
  useBrainNavigationState,
} from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import { checkBrainEntry } from './brain-entry';
import { ShellSignedOutAlert } from './ShellSignedOutNotice';
import { installShellClients, recheckShellAccountSession } from './shell-data';
import { shellBrainPath } from './shell-paths';
import { useBrainAccessRefresh } from './use-brain-access-refresh';

const brainId = '11111111-2222-4333-8444-555555555555';
const member = {
  id: brainId,
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Project',
  alias: 'project',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};
const UNVERIFIED = 'Access could not be checked. You can keep working.';
let signedIn: boolean;
let deactivatedAt: string | null;
let accountReads: number;
let accountAnswer: PromiseWithResolvers<void> | null;
const stops: (() => void)[] = [];

keepPageWhenAccountSessionEnds(recheckShellAccountSession);

const root = createRootRoute({ component: Outlet });
const brain = createRoute({
  getParentRoute: () => root,
  path: '/$workspace/$brain',
  beforeLoad: ({ params, location, abortController }) =>
    checkBrainEntry({
      brainPath: shellBrainPath(params.workspace, params.brain),
      preload: false,
      hash: location.hash,
      signal: abortController.signal,
    }),
  component: Content,
});
function SignedOutState() {
  return useAccountSessionEnded() ? <ShellSignedOutAlert /> : null;
}
function Content(): ReactNode {
  useBrainAccessRefresh();
  const { access } = brain.useRouteContext();
  const params = brain.useParams();
  return access === null ? null : (
    <>
      <SignedOutState />
      <output data-testid="entry-answer">{access.kind}</output>
      <BrainAccessBoundary
        access={access}
        brainPath={shellBrainPath(params.workspace, params.brain)}
      >
        {(shown) => <output>{shown.kind === 'member' ? 'Editor' : shown.kind}</output>}
      </BrainAccessBoundary>
    </>
  );
}
function BrainNavigationProbe() {
  const { saving, loginUrl } = useBrainNavigationState();
  return (
    <output data-testid="project-navigation">
      {saving ? 'saving' : loginUrl === null ? 'saved and stayed' : 'not saved'}
    </output>
  );
}
function open() {
  const router = createRouter({
    routeTree: root.addChildren([brain]),
    trailingSlash: 'preserve',
    history: createMemoryHistory({ initialEntries: ['/team/project/'] }),
  });
  renderWithI18n(<RouterProvider router={router} />);
}
beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  signedIn = true;
  deactivatedAt = null;
  accountReads = 0;
  accountAnswer = null;
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: '/team/project' });
  routePublicApiRequests(window, async (_scope, input) => {
    const url = new URL(input, location.origin);
    if (url.pathname === '/v1/me') {
      accountReads++;
      await accountAnswer?.promise;
      return signedIn
        ? Response.json({
            userId: 'reader',
            name: 'Reader',
            email: 'reader@example.test',
            image: null,
            imageSource: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            companyDomain: null,
            deactivatedAt,
          })
        : Response.json(
            { defined: false, code: 'UNAUTHORIZED', message: 'Sign in required' },
            { status: 401 },
          );
    }
    return Response.json(member);
  });
});
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  cleanup();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
});

test('an access check the ended session interrupted leaves only the signed-out state', async () => {
  stops.push(registerBrainSessionRecovery({ save: async () => {}, resume: () => {} }));
  open();
  await screen.findByText('Editor');
  signedIn = false;
  accountAnswer = Promise.withResolvers<void>();
  const readsBefore = accountReads;
  let checked: Promise<void> | undefined;
  act(() => {
    checked = recheckBrainAccess();
  });
  await waitFor(() => expect(accountReads).toBeGreaterThan(readsBefore));
  act(() => reportBrainSessionEnded('/team/project'));
  await screen.findByText("You're signed out");
  accountAnswer.resolve();
  await act(async () => checked);
  await waitFor(() => expect(screen.getByTestId('entry-answer').textContent).toBe('unavailable'));
  expect(screen.getByText('Editor')).toBeTruthy();
  expect(screen.queryByText(UNVERIFIED)).toBeNull();
  expect(screen.getByText("You're signed out")).toBeTruthy();
});

test('a brain session that ends because the account was deleted saves the open work, then reloads onto the deleted-account screen instead of staying signed out', async () => {
  const saves: string[] = [];
  stops.push(
    registerBrainSessionRecovery({
      save: async () => {
        saves.push('saved');
      },
      resume: () => {},
    }),
  );
  const navigations = catchPageNavigations();
  open();
  await screen.findByText('Editor');
  deactivatedAt = '2026-11-13T12:00:00.000Z';

  act(() => reportBrainSessionEnded('/team/project'));

  await waitFor(() =>
    expect(navigations).toEqual([expect.objectContaining({ navigationType: 'reload' })]),
  );
  expect(saves).toEqual(['saved']);
});

test('a brain session that ends while the account is merely signed out stays signed out and does not reload', async () => {
  stops.push(registerBrainSessionRecovery({ save: async () => {}, resume: () => {} }));
  const answers: ReturnType<typeof recheckShellAccountSession>[] = [];
  keepPageWhenAccountSessionEnds(() => {
    const answer = recheckShellAccountSession();
    answers.push(answer);
    return answer;
  });
  stops.push(() => keepPageWhenAccountSessionEnds(recheckShellAccountSession));
  const navigations = catchPageNavigations();
  open();
  renderWithI18n(<BrainNavigationProbe />);
  await screen.findByText('Editor');
  signedIn = false;

  act(() => reportBrainSessionEnded('/team/project'));

  await screen.findByText("You're signed out");
  await waitFor(() =>
    expect(screen.getByTestId('project-navigation').textContent).toBe('saved and stayed'),
  );
  expect(answers).toHaveLength(1);
  expect(await answers[0]).toBe('ended');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(navigations).toEqual([]);
});
