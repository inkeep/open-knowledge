import { cloudBrainAddressOf } from '@inkeep/openknowledge-core/cloud-desktop-link';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  accountKey,
  type BrainIdentity,
  type CloudAccountRef,
  homeKey,
  loneFileDigest,
  type PlaceRef,
} from '@inkeep/openknowledge-core/names';
import {
  knownNotificationSubject,
  workspacePathById,
} from '@inkeep/openknowledge-core/notifications-api';
import { type PublicApiClient, paginate } from '@inkeep/openknowledge-core/public-api';
import type {
  BrainDestination,
  LoneFileSession,
  ThisMacArrival,
  WindowTarget,
  WindowTargetDelivery,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { RouterHistory } from '@tanstack/react-router';
import { requestOpenAgentChat } from '@/comments/open-agent-chat';
import { showSoleDocument } from '@/editor/page-list-cache';
import { siteAddress } from '@/lib/app-route';
import { enterLoneFile } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { warnPublicApiFailure } from '@/lib/public-api-failure';
import { seedInitialDocHash } from '@/lib/single-file-initial-doc';
import { notificationWorkspacePath } from '@/notifications/inbox-entry-target';
import { arriveAsNotice, openSharedFile, openShellPage } from '../brain-switch';
import { nextNavigationStay } from '../navigation-stays';
import type { ShellRouter } from '../router';
import type { ShellWindowKind } from '../router-context';
import { settingsPageDestination } from '../settings-page-destination';
import { sharedFileTarget } from '../shared-file-target';
import { shellAccountApi, signedInSessionQueryOptions } from '../shell-data';
import { shellBrainPath } from '../shell-paths';
import {
  CLOUD_PAGE_PATH,
  cloudPageHref,
  LONE_FILE_PATH,
  localBrainHref,
  THIS_COMPUTER_HOME_PATH,
} from '../this-computer-paths';
import { accountPageHost } from '../use-account-settings-pages';
import { arrivalHash, cloudBrainHref, finishArrival, prepareArrival } from './brain-arrival';
import { goToCloudPage } from './cloud-page';
import { goToBrain } from './go-to-brain';
import { goToThisComputerHome } from './local-brain-navigation';
import { forgetSettledWindowTargets, noteWindowTargetSettled } from './settled-window-target';
import { landingBridge, loneFileBridge } from './window-bridge';

const SHARED_DOCUMENTS_PAGE_SIZE = 50;

type NoticeTarget = Extract<WindowTarget, { readonly kind: 'notice' }>;
type CloudPageTarget = Extract<WindowTarget, { readonly kind: 'cloud-page' }>;

type HomeTarget = Extract<WindowTarget, { readonly kind: 'home' }>;

async function goToPlaceHome(router: ShellRouter, place: PlaceRef) {
  if (place.host === 'device') await goToThisComputerHome(router);
  else await router.navigate({ href: workspacePathById(place.workspaceId) });
}

function openHomeDestination(target: HomeTarget): void {
  if (target.destination !== undefined)
    requestOpenAgentChat(target.destination.agentSession, homeKey(target.place));
}

function signedInAs(account: CloudAccountRef): boolean {
  const session = queryClient.getQueryData(signedInSessionQueryOptions().queryKey);
  return session?.status === 'signed-in' && accountKey(session.account) === accountKey(account);
}

async function findSharedDocument(accountId: string, brainId: string, documentId: string) {
  const api = shellAccountApi(accountId);
  const list = (input: Parameters<PublicApiClient['me']['sharedDocuments']['list']>[0]) =>
    api.me.sharedDocuments.list(input);
  for await (const item of paginate(list, { limit: SHARED_DOCUMENTS_PAGE_SIZE }))
    if (item.brainId === brainId && item.id === documentId) return item;
  return undefined;
}

async function sharedDocument(account: CloudAccountRef, brainId: string, documentId: string) {
  if (!signedInAs(account)) return null;
  const shared = await findSharedDocument(account.accountId, brainId, documentId).catch(
    (error: unknown) => {
      warnPublicApiFailure('shared-document-notice-unavailable', error, {
        read: 'shared-documents',
      });
      return null;
    },
  );
  const target = shared ? sharedFileTarget(siteAddress(shared.url)) : null;
  return shared && target ? { title: shared.title, target } : null;
}

async function openSharedDocument(
  router: ShellRouter,
  account: CloudAccountRef,
  brainId: string,
  documentId: string,
): Promise<void> {
  const arrival = arriveAsNotice(router);
  let opened = false;
  try {
    const shared = await sharedDocument(account, brainId, documentId);
    if (shared === null || arrival.outrun()) return;
    opened = true;
    const { title, target } = shared;
    await openSharedFile(router, { ...target, name: title, focus: 'heading' });
  } finally {
    arrival.leave(opened);
  }
}

type NoticeOpening =
  | { readonly kind: 'page'; readonly href: string }
  | { readonly kind: 'shared-document'; readonly brainId: string; readonly documentId: string }
  | {
      readonly kind: 'brain';
      readonly brain: BrainIdentity;
      readonly destination: BrainDestination | undefined;
    };

function noticeOpening(notice: NoticeTarget): NoticeOpening | null {
  const subject = knownNotificationSubject(notice.subject);
  if (subject === null) return null;
  const workspacePath = notificationWorkspacePath(notice);
  if (workspacePath !== null) return { kind: 'page', href: workspacePath };
  if (notice.brainId === null) return null;
  if (subject.kind === 'document')
    return { kind: 'shared-document', brainId: notice.brainId, documentId: subject.id };
  return {
    kind: 'brain',
    brain: { host: 'cloud', server: notice.account.server, brainId: notice.brainId },
    destination:
      subject.kind === 'comment_thread' ? { kind: 'thread', thread: subject.id } : undefined,
  };
}

async function openNotice(router: ShellRouter, notice: NoticeTarget): Promise<void> {
  const opening = noticeOpening(notice);
  switch (opening?.kind) {
    case undefined:
      return;
    case 'page':
      await router.navigate({ href: opening.href });
      return;
    case 'shared-document':
      await openSharedDocument(router, notice.account, opening.brainId, opening.documentId);
      return;
    case 'brain':
      await goToBrain(router, opening.brain, {
        focus: 'heading',
        destination: opening.destination,
      });
      return;
  }
}

export async function goToWindowTarget(
  router: ShellRouter,
  target: WindowTarget,
): Promise<boolean> {
  switch (target.kind) {
    case 'settings': {
      const page = settingsPageDestination(target.section ?? null, true, accountPageHost());
      const path = page.path;
      await openShellPage(router, {
        name: i18n._(page.label),
        focus: 'heading',
        arrivalPath: path,
        navigate: () => router.navigate({ to: path }),
      });
      return false;
    }
    case 'brain':
      await goToBrain(router, target.brain, { focus: 'heading', destination: target.destination });
      return false;
    case 'cloud-page':
      return goToCloudPage(router, target);
    case 'notice':
      await openNotice(router, target);
      return false;
    case 'this-mac-home':
      await goToThisComputerHome(router, target.arrival);
      return (
        target.arrival.kind === 'migrate-projects' &&
        router.history.location.state.thisMacArrival?.kind === 'migrate-projects'
      );
    case 'home':
      await goToPlaceHome(router, target.place);
      openHomeDestination(target);
      return false;
  }
}

interface StartLocation {
  readonly href: string;
  readonly thisMacArrival?: ThisMacArrival;
}

function brainStartLocation(
  brain: BrainIdentity,
  destination: BrainDestination | undefined,
): StartLocation {
  if (brain.host === 'cloud') return { href: cloudBrainHref(brain, destination) };
  prepareArrival(brain, destination);
  finishArrival(brain, destination);
  return { href: `${localBrainHref(brain.brainId)}${arrivalHash(brain, destination) ?? ''}` };
}

async function noticeStartLocation(
  notice: NoticeTarget,
  accountReady: Promise<unknown> | undefined,
): Promise<StartLocation | null> {
  const opening = noticeOpening(notice);
  switch (opening?.kind) {
    case undefined:
      return null;
    case 'page':
      return { href: opening.href };
    case 'shared-document': {
      await accountReady;
      const shared = await sharedDocument(notice.account, opening.brainId, opening.documentId);
      if (shared === null) return null;
      const { target } = shared;
      return { href: `${shellBrainPath(target.workspace, target.brain)}/#${target.hash}` };
    }
    case 'brain':
      return brainStartLocation(opening.brain, opening.destination);
  }
}

async function startLocationOf(
  target: WindowTarget,
  accountReady?: Promise<unknown>,
): Promise<StartLocation | null> {
  switch (target.kind) {
    case 'settings': {
      if (target.section === undefined) await accountReady;
      const page = settingsPageDestination(target.section ?? null, true, accountPageHost());
      return { href: page.path };
    }
    case 'brain':
      return Promise.resolve(brainStartLocation(target.brain, target.destination));
    case 'cloud-page':
      return { href: cloudPageHref(target.server, target.path) };
    case 'notice':
      return noticeStartLocation(target, accountReady);
    case 'this-mac-home':
      return Promise.resolve({ href: THIS_COMPUTER_HOME_PATH, thisMacArrival: target.arrival });
    case 'home':
      openHomeDestination(target);
      return Promise.resolve({
        href:
          target.place.host === 'device'
            ? THIS_COMPUTER_HOME_PATH
            : workspacePathById(target.place.workspaceId),
      });
  }
}

function loneFileDocumentPath(session: LoneFileSession): DocumentPath {
  const folder = session.documentName.slice(0, session.documentName.lastIndexOf('/') + 1);
  return DocumentPathSchema.parse(`${folder}${session.fileName}`);
}

async function openLoneFile(history: RouterHistory): Promise<void> {
  const session = await loneFileBridge().session();
  if (session === null) return;
  enterLoneFile(session, await loneFileDigest(session.path));
  const path = loneFileDocumentPath(session);
  showSoleDocument(session.documentName, path);
  seedInitialDocHash({
    initialDoc: path,
    getHash: () => (history.location.pathname === LONE_FILE_PATH ? history.location.hash : ''),
    setHash: (hash) => history.replace(`${LONE_FILE_PATH}${hash}`),
  });
}

export async function openStartTarget(
  windowKind: ShellWindowKind,
  history: RouterHistory,
  accountReady?: Promise<unknown>,
): Promise<void> {
  if (windowKind === 'lone-file') {
    await openLoneFile(history).catch((error: unknown) => {
      console.warn('[desktop-window] the window could not open its lone file', error);
    });
    return;
  }
  const location = await landingBridge()
    .takeStartTarget()
    .then((target) => (target === null ? null : startLocationOf(target, accountReady)))
    .catch((error: unknown) => {
      console.warn('[desktop-window] the window could not go to its start target', error);
      return null;
    });
  if (location === null) return;
  history.replace(
    location.href,
    location.thisMacArrival === undefined ? undefined : { thisMacArrival: location.thisMacArrival },
  );
}

function showsCloudPage(router: ShellRouter, target: CloudPageTarget): boolean {
  const address = cloudBrainAddressOf(target);
  const { pathname, search } = router.history.location;
  if (pathname === CLOUD_PAGE_PATH) {
    const shown = new URLSearchParams(search);
    const waiting = cloudBrainAddressOf({
      server: shown.get('server') ?? '',
      path: shown.get('path') ?? '',
    });
    return waiting?.path === address?.path;
  }
  return (
    address !== undefined && (pathname === address.path || pathname.startsWith(`${address.path}/`))
  );
}

function windowFollowed(router: ShellRouter, target: WindowTarget, start: string): boolean {
  if (target.kind === 'cloud-page') return showsCloudPage(router, target);
  return router.history.location.href !== start;
}

function watchNavigations(router: ShellRouter): {
  readonly router: ShellRouter;
  readonly navigating: () => boolean;
} {
  let navigating = false;
  const watched = new Proxy(router, {
    get(shown, property) {
      if (property === 'navigate')
        return (...args: Parameters<ShellRouter['navigate']>) => {
          navigating = true;
          return shown.navigate(...args);
        };
      const value: unknown = Reflect.get(shown, property, shown);
      return typeof value === 'function' ? value.bind(shown) : value;
    },
  });
  return { router: watched, navigating: () => navigating };
}

export interface WindowTargetInbox {
  follow(router: ShellRouter): () => void;
}

export function receiveWindowTargets(): WindowTargetInbox {
  forgetSettledWindowTargets();
  const waiting: WindowTargetDelivery[] = [];
  let following: ShellRouter | null = null;
  let latest = 0;
  const landing = landingBridge();
  const go = async (router: ShellRouter, { target, delivery }: WindowTargetDelivery) => {
    latest = delivery;
    const start = router.history.location.href;
    const watched = watchNavigations(router);
    const stay = nextNavigationStay(watched.navigating);
    let stayed = false;
    let accepted = false;
    const arrival = goToWindowTarget(watched.router, target);
    try {
      stayed = await Promise.race([
        arrival.then((acceptedThere) => {
          accepted = acceptedThere;
          return false;
        }),
        stay.stayed,
      ]);
    } catch (error) {
      console.warn('[desktop-window] the window could not go to a target', error);
    } finally {
      stay.stop();
    }
    const followed = !stayed && (accepted || windowFollowed(router, target, start));
    if (latest === delivery && !followed) {
      try {
        await landing.targetNotFollowed(delivery);
      } catch (error) {
        console.warn('[desktop-window] main was not told that a target was not followed', error);
      }
    }
    noteWindowTargetSettled(delivery);
  };
  landing.onTarget((handed) => {
    if (following === null) waiting.push(handed);
    else void go(following, handed);
  });
  return {
    follow(router) {
      following = router;
      for (const handed of waiting.splice(0)) void go(router, handed);
      return () => {
        if (following === router) following = null;
      };
    },
  };
}
