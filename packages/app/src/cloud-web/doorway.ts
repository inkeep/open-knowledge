import { workspacePathById } from '@inkeep/openknowledge-core/notifications-api';
import { redirect } from '@tanstack/react-router';
import { welcomeHref } from '@/components/welcome/welcome';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import { clients } from '@/lib/data/clients/installed-clients';
import type { BillingCheckoutStart } from '@/settings/sections/billing-view';
import { ACCOUNT_WORKSPACES_PATH } from './account-return';
import { askThisComputerWhoIsSignedIn } from './desktop-window/this-computer-account';
import { readThisComputerLanding } from './desktop-window/this-computer-landing';
import {
  type AccountRead,
  type DoorwayDestination,
  type DoorwayRead,
  type DoorwayReads,
  type ReadFreshness,
  settleBareDoorway,
  settleDoorway,
  type WorkspacesRead,
} from './doorway-state';
import { WORKSPACE_BILLING_SECTION } from './settings-sections';
import { readShellQuery, readSignedInAccount, shellQueries } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { findLandingWorkspace, readLandingBrains } from './workspace-landing';

export class DoorwayReadFailure extends Error {
  override name = 'DoorwayReadFailure';
  readonly read: DoorwayRead;

  constructor(read: DoorwayRead, cause: unknown) {
    super(`The doorway could not read the ${read}.`, { cause });
    this.read = read;
  }
}

export class DoorwayWaitsForBackgroundProcess extends Error {
  override name = 'DoorwayWaitsForBackgroundProcess';

  constructor() {
    super('The doorway waits until the background process runs again.');
  }
}

function readAccountOfSession(): Promise<AccountRead> {
  return readSignedInAccount().then(
    (account): AccountRead => ({ kind: 'signed-in', accountId: account.id }),
    (cause: unknown): AccountRead =>
      hasAccountSessionEnded() ? { kind: 'signed-out' } : { kind: 'failed', cause },
  );
}

async function readAccount(): Promise<AccountRead> {
  if (!servesThisComputer()) return readAccountOfSession();
  const answer = await askThisComputerWhoIsSignedIn();
  switch (answer) {
    case 'answered':
      return readAccountOfSession();
    case 'background-process-needs-you':
      return { kind: 'background-process-needs-you' };
    case 'failed':
      return { kind: 'signed-out' };
  }
}

function readWorkspaces(accountId: string, freshness: ReadFreshness): Promise<WorkspacesRead> {
  const options = shellQueries(accountId).workspaces();
  return readShellQuery(freshness === 'fresh' ? { ...options, staleTime: 0 } : options).then(
    (page): WorkspacesRead => ({ kind: 'listed', workspaces: shellWorkspaces(page) }),
    (cause: unknown): WorkspacesRead => ({ kind: 'failed', cause }),
  );
}

const doorwayReads: DoorwayReads = {
  account: readAccount,
  workspaces: readWorkspaces,
  landingWorkspace: findLandingWorkspace,
  landingBrains: (accountId, workspace) => readLandingBrains(accountId, workspace, 'cached'),
};

function servesThisComputer(): boolean {
  return clients().thisComputer !== null;
}

async function landOnThisComputer(): Promise<never> {
  const brainId = await readThisComputerLanding();
  throw brainId === null
    ? redirect({ to: '/this-device/' })
    : redirect({ to: '/this-device/$brainId/', params: { brainId } });
}

async function followDestination(
  destination: DoorwayDestination,
  signInReturn: string,
): Promise<never> {
  switch (destination.kind) {
    case 'brain':
      throw redirect({
        to: '/$workspace/$brain/',
        params: { workspace: destination.workspace, brain: destination.brain },
      });
    case 'home':
      throw redirect({ to: '/$workspace', params: { workspace: destination.workspace } });
    case 'workspace-settings':
      throw redirect({
        to: '/$workspace/~/settings/$',
        params: { workspace: destination.workspace, _splat: destination.section },
      });
    case 'account-workspaces':
      throw redirect({ to: ACCOUNT_WORKSPACES_PATH });
    case 'setup':
    case 'this-computer':
      if (servesThisComputer()) return landOnThisComputer();
      throw redirect({ to: '/setup' });
    case 'sign-in':
      if (servesThisComputer()) return landOnThisComputer();
      throw redirect({
        href: welcomeHref({ mode: 'login', next: signInReturn }),
        reloadDocument: true,
      });
    case 'background-process-needs-you':
      throw new DoorwayWaitsForBackgroundProcess();
    case 'read-failed':
      throw new DoorwayReadFailure(destination.read, destination.cause);
  }
}

export async function enterByTheDoorway(): Promise<never> {
  if (clients().kind === 'device') return landOnThisComputer();
  return followDestination(await settleBareDoorway(doorwayReads), '/');
}

export async function enterWorkspaceById(
  workspaceId: string,
  signInReturn = workspacePathById(workspaceId),
): Promise<{ readonly accountId: string }> {
  if (clients().kind === 'device') return landOnThisComputer();
  const destination = await settleDoorway({ kind: 'workspace-by-id', workspaceId }, doorwayReads);
  if (destination.kind === 'not-listed') return { accountId: destination.accountId };
  return followDestination(destination, signInReturn);
}

export async function enterWorkspaceSettingsById(
  workspaceId: string,
  section: string,
  signInReturn: string,
  checkoutStart: BillingCheckoutStart | null,
): Promise<void> {
  if (clients().kind === 'device') return landOnThisComputer();
  const destination = await settleDoorway(
    { kind: 'workspace-settings-by-id', workspaceId, section },
    doorwayReads,
  );
  if (destination.kind === 'not-listed') return;
  if (
    destination.kind === 'workspace-settings' &&
    section === WORKSPACE_BILLING_SECTION.id &&
    checkoutStart !== null &&
    !isDesktopPage()
  )
    throw redirect({
      to: '/$workspace/~/settings/$',
      params: { workspace: destination.workspace, _splat: WORKSPACE_BILLING_SECTION.id },
      search: checkoutStart,
      replace: true,
    });
  return followDestination(destination, signInReturn);
}
