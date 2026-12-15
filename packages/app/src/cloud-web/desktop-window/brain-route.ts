import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import { clients } from '@/lib/data/clients/installed-clients';
import { brainAccessFailure } from '../brain-access';
import { readShellQuery, shellQueries } from '../shell-data';
import { shellWorkspaces } from '../shell-lists';
import { readThisComputerAccount } from './this-computer-account';

export type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export interface ShownCloudBrain {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspace: string;
  readonly brain: string;
  readonly name: string;
}

export type CloudBrainArrival =
  | { readonly kind: 'shown'; readonly brain: ShownCloudBrain }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'background-process-needs-you' }
  | { readonly kind: 'cannot-say' };

function arrivalOfFailure(error: unknown): CloudBrainArrival {
  switch (brainAccessFailure(error, 'project')) {
    case 'signed-out':
      return { kind: 'signed-out' };
    case 'none':
      return { kind: 'refused' };
    case 'unavailable':
    case 'offline':
      return { kind: 'unreachable' };
  }
}

function aliasesOfBrainLink(url: string | null): readonly [string, string] | null {
  const pathname = url === null ? null : URL.parse(url)?.pathname;
  const [workspace, brain, ...rest] = pathname?.split('/').filter(Boolean) ?? [];
  return workspace !== undefined && brain !== undefined && rest.length === 0
    ? [workspace, brain]
    : null;
}

async function listedWorkspaceAlias(
  accountId: string,
  workspaceId: string,
): Promise<string | null> {
  const listed = await readShellQuery(shellQueries(accountId).workspaces());
  return shellWorkspaces(listed).find((entry) => entry.workspaceId === workspaceId)?.alias ?? null;
}

async function readShownBrain(
  accountId: string,
  brainId: CloudBrainIdentity['brainId'],
): Promise<CloudBrainArrival> {
  const brain = await readShellQuery(shellQueries(accountId).brain(brainId));
  const linked = aliasesOfBrainLink(brain.url);
  const workspace = linked?.[0] ?? (await listedWorkspaceAlias(accountId, brain.workspaceId));
  if (workspace === null) return { kind: 'refused' };
  return {
    kind: 'shown',
    brain: {
      accountId,
      workspaceId: brain.workspaceId,
      workspace,
      brain: linked?.[1] ?? brain.alias,
      name: brain.name,
    },
  };
}

export async function classifyCloudBrain(brain: CloudBrainIdentity): Promise<CloudBrainArrival> {
  const { cloudServer, thisComputer } = clients();
  if (thisComputer === null) throw new Error('This page has no clients for this computer.');
  if (brain.server !== cloudServer) return { kind: 'refused' };
  const startedAt = Date.now();
  const account = await readThisComputerAccount(thisComputer.backgroundProcess);
  const accountMs = Date.now() - startedAt;
  const arrival: CloudBrainArrival =
    account.kind === 'signed-in'
      ? await readShownBrain(account.accountId, brain.brainId).catch(arrivalOfFailure)
      : { kind: account.kind };
  const cause = account.kind === 'cannot-say' ? ` (${account.cause})` : '';
  console.info(
    `[cloud-arrival] ${arrival.kind}${cause} after ${Date.now() - startedAt}ms (account ${accountMs}ms) at ${Math.round(performance.now())}ms after the page loaded`,
  );
  return arrival;
}
