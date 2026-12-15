import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Page } from '@playwright/test';
import { configureBrainGitRepositories } from '../../support/git-fixture.test-helper.ts';
import { openBrainById, openFolderAsBrain } from './local-brains';
import { expect } from './smoke-test';

export interface OpenedBrain {
  readonly brainId: DeviceBrainId;
  readonly origin: string;
}

const LOCAL_BRAIN_ROUTES = `${APP_SHELL_ORIGIN}/this-device/`;

const BRAIN_PAGE_EDITOR = '[data-slot="pane-card"][data-pane="editor"]';

async function expectBrainPageShown(page: Page): Promise<void> {
  await expect(
    page.locator(BRAIN_PAGE_EDITOR),
    "the brain's page never showed its editor",
  ).toBeAttached({
    timeout: 30_000,
  });
}

export function localBrainAddress(brainId: DeviceBrainId, path?: DocumentPath): string {
  const route = `${LOCAL_BRAIN_ROUTES}${encodeURIComponent(brainId)}/`;
  return path === undefined ? route : `${route}${documentLinkHash(path)}`;
}

export function localBrainShownAt(address: string): DeviceBrainId | undefined {
  if (!address.startsWith(LOCAL_BRAIN_ROUTES)) return undefined;
  const rest = address.slice(LOCAL_BRAIN_ROUTES.length);
  const end = rest.indexOf('/');
  return end === -1 ? undefined : parseDeviceBrainId(decodeURIComponent(rest.slice(0, end)));
}

export async function waitForLocalBrainRoute(page: Page): Promise<DeviceBrainId> {
  await expect
    .poll(() => localBrainShownAt(page.url()), {
      timeout: 30_000,
      message: 'the window never moved to a brain on this computer',
    })
    .toBeDefined();
  const brainId = localBrainShownAt(page.url());
  if (brainId === undefined) throw new Error(`the window left the brain's address: ${page.url()}`);
  await expectBrainPageShown(page);
  return brainId;
}

export async function showLocalBrain(
  page: Page,
  brainId: DeviceBrainId,
  path?: DocumentPath,
): Promise<void> {
  await page.goto(localBrainAddress(brainId, path), { timeout: 30_000 });
  await expectBrainPageShown(page);
}

async function openPickedFolder(page: Page, folder: string): Promise<OpenedBrain> {
  const opened = await openFolderAsBrain(page);
  if (opened.kind === 'ready') return { brainId: opened.brainId, origin: opened.origin };
  if (opened.kind === 'brain' && opened.brain.host === 'device') {
    const reopened = await openBrainById(page, opened.brain.brainId);
    if (reopened.kind === 'ready')
      return { brainId: opened.brain.brainId, origin: reopened.origin };
    throw new Error(`opening the brain at ${folder} by id answered ${JSON.stringify(reopened)}`);
  }
  throw new Error(`opening ${folder} answered ${JSON.stringify(opened)}`);
}

export async function openBrainOfFolder(page: Page, folder: string): Promise<OpenedBrain> {
  const opened = await openPickedFolder(page, folder);
  await configureBrainGitRepositories(folder, opened.origin);
  return opened;
}

export async function openFolderInWindow(
  page: Page,
  folder: string,
  path?: DocumentPath,
): Promise<OpenedBrain> {
  const opened = await openBrainOfFolder(page, folder);
  await showLocalBrain(page, opened.brainId, path);
  return opened;
}

export async function nextMainWindow(
  app: ElectronApplication,
  trigger: () => Promise<void>,
): Promise<Page> {
  const opened = app.waitForEvent('window', { timeout: 20_000 });
  await trigger();
  const page = await opened;
  await expect
    .poll(() => page.evaluate(() => window.okDesktop?.windowKind), { timeout: 20_000 })
    .toBe('main');
  return page;
}

export function openNewMainWindow(app: ElectronApplication, from: Page): Promise<Page> {
  return nextMainWindow(app, () =>
    from.evaluate(async () => {
      const bridge = window.okDesktop;
      if (bridge === undefined) throw new Error('This page has no desktop menu bridge');
      await bridge.menu.dispatch({ kind: 'command', command: 'new-window' });
    }),
  );
}
