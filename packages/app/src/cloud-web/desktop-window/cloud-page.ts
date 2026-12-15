import { parseCloudPageLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';
import { notFound, redirect } from '@tanstack/react-router';
import { brainAddressOfRoute, isSettingsTail, routeOfBrainAddress } from '@/lib/app-route';
import { brainSettingsSectionOf, carryBrainSettings } from '@/lib/brain-settings-address';
import { clients } from '@/lib/data/clients/installed-clients';
import { revealEditor } from '@/lib/reveal-editor';
import { checkBeforeBrainEntry } from '../brain-entry';
import {
  openShellPage,
  requestArrivalFocus,
  switchToBrain,
  takePlaceInNavigationOrder,
} from '../brain-switch';
import type { ShellRouter } from '../router';
import { shellBrainPath } from '../shell-paths';
import { CLOUD_PAGE_PATH } from '../this-computer-paths';
import type { UnshownCloudBrain } from './cloud-brain-entry';
import { readThisComputerAccount, type ThisComputerAccount } from './this-computer-account';

type CloudPageTarget = Extract<WindowTarget, { readonly kind: 'cloud-page' }>;

export interface CloudPageSearch {
  readonly server?: string;
  readonly path?: string;
}

interface CloudPage {
  readonly workspace: string;
  readonly brain: string;
  readonly href: string;
  readonly at: { readonly hash: string } | { readonly settingsSection: string };
  readonly settingsOverPage: string | null;
}

export function readCloudPageSearch(search: Record<string, unknown>): CloudPageSearch {
  return {
    ...(typeof search.server === 'string' ? { server: search.server } : {}),
    ...(typeof search.path === 'string' ? { path: search.path } : {}),
  };
}

function cloudPageOf({ server, path }: CloudPageSearch): CloudPage | null {
  const link = parseCloudPageLink(`${server ?? ''}${path ?? ''}`);
  if (link === null || link.server !== clients().cloudServer) return null;
  const { workspace, brain } = link;
  const brainPath = shellBrainPath(workspace, brain);
  const address = new URL(link.path, link.server);
  const tail = address.pathname.slice(`${brainPath}/~/`.length);
  if (isSettingsTail(tail))
    return {
      workspace,
      brain,
      href: link.path,
      at: { settingsSection: tail.split('/').slice(1).join('/') },
      settingsOverPage: null,
    };
  const hash = routeOfBrainAddress(brainPath, address);
  const shown = parseCloudPageLink(`${link.server}${brainAddressOfRoute(brainPath, hash)}`);
  if (shown?.workspace !== workspace || shown.brain !== brain) return null;
  return {
    workspace,
    brain,
    href: carryBrainSettings(shown.path, address.search),
    at: { hash },
    settingsOverPage: brainSettingsSectionOf(address.search),
  };
}

async function thisComputerAccount(): Promise<ThisComputerAccount> {
  const { thisComputer } = clients();
  if (thisComputer === null) throw notFound();
  return readThisComputerAccount(thisComputer.backgroundProcess);
}

async function reasonNotToEnter(
  { workspace, brain, at }: CloudPage,
  signal: AbortSignal,
): Promise<UnshownCloudBrain | null> {
  const account = await thisComputerAccount();
  if (signal.aborted) return { kind: 'signed-out' };
  if (account.kind === 'cannot-say')
    console.warn(
      `[cloud-page] the account of this computer could not be read (${account.errorName})`,
    );
  if (account.kind !== 'signed-in') return account;
  const hash = 'hash' in at ? at.hash.replace(/^#/, '') : '';
  const access = await checkBeforeBrainEntry(shellBrainPath(workspace, brain), hash, signal);
  return access.kind === 'signed-out' ? { kind: 'signed-out' } : null;
}

export async function enterCloudPage(
  search: CloudPageSearch,
  signal: AbortSignal,
): Promise<UnshownCloudBrain> {
  const page = cloudPageOf(search);
  if (page === null) throw notFound();
  const arrival = await reasonNotToEnter(page, signal);
  if (arrival === null) throw redirect({ href: page.href, replace: true });
  if (!signal.aborted) requestArrivalFocus(CLOUD_PAGE_PATH);
  return arrival;
}

export async function goToCloudPage(
  router: ShellRouter,
  target: CloudPageTarget,
): Promise<boolean> {
  const page = cloudPageOf(target);
  const order = takePlaceInNavigationOrder(router);
  const signedIn = page !== null && (await thisComputerAccount()).kind === 'signed-in';
  if (order.superseded()) return false;
  if (page === null || !signedIn) {
    const { server, path } = target;
    await openShellPage(
      router,
      {
        name: t`a brain`,
        arrivalPath: CLOUD_PAGE_PATH,
        focus: 'heading',
        navigate: () => router.navigate({ to: '/cloud_page', search: { server, path } }),
      },
      order.attempt(),
    );
    return false;
  }
  const { workspace, brain, at, settingsOverPage } = page;
  let accepted = false;
  const onAccepted = (): void => {
    accepted = true;
    if ('hash' in at) revealEditor();
  };
  await switchToBrain(
    router,
    {
      workspace,
      brain,
      name: brain,
      refreshBrains: () => {},
      focus: 'heading',
      checksBeforeLeaving: true,
      ...at,
      ...(settingsOverPage === null ? {} : { settingsSection: settingsOverPage }),
      onAccepted,
    },
    order.attempt(),
  );
  return accepted;
}
