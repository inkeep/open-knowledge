import { expect, onTestFinished, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import type { DesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { openCornerWindow } from './corner-stack-window.test-helper';

const CLOSE = 'Close toast';

async function expectInTheToastTray(element: Element) {
  await expect.poll(() => element.hasAttribute('data-starting-style')).toBe(false);
  await Promise.all(element.getAnimations().map((animation) => animation.finished));
  const bounds = element.getBoundingClientRect();
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.height).toBeGreaterThan(0);
  expect(bounds.left).toBeGreaterThan(innerWidth / 2);
  expect(bounds.right).toBeLessThanOrEqual(innerWidth);
  expect(bounds.bottom).toBeLessThanOrEqual(innerHeight);
  expect(bounds.bottom).toBeGreaterThan(innerHeight / 2);
  const hit = document.elementFromPoint(
    bounds.left + bounds.width / 2,
    bounds.top + bounds.height / 2,
  );
  expect(hit !== null && element.contains(hit)).toBe(true);
}

interface NoticeExample {
  readonly name: string;
  readonly body: string;
  readonly buttons: readonly string[];
  readonly show: (bridge: DesktopBridgeStandIn) => void;
  readonly link?: {
    readonly name: string;
    readonly url: string;
    readonly retriesOnOpenFailure?: true;
  };
}

const examples: readonly NoticeExample[] = [
  {
    name: 'ready to install offers Relaunch and can be closed',
    body: 'Version 9.9.9 is ready',
    buttons: ["What's new", 'Relaunch', CLOSE],
    show: (bridge) => bridge.updateEvents.downloaded({ version: '9.9.9' }),
  },
  {
    name: 'checking for updates shows progress that cannot be closed',
    body: 'Checking for updates…',
    buttons: [],
    show: (bridge) => bridge.updateEvents.manualCheck({ phase: 'started' }),
  },
  {
    name: 'getting the latest version shows progress that cannot be closed',
    body: 'Getting the latest version…',
    buttons: [],
    show: (bridge) => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }),
  },
  {
    name: 'an install failure offers Retry and a manual download',
    body: "Couldn't install version 9.9.9",
    buttons: ['Copy message', 'Download', 'Try again', CLOSE],
    show: (bridge) =>
      bridge.updateEvents.relaunchFailed({
        version: '9.9.9',
        downloadUrl: 'https://example.test/download',
      }),
    link: { name: 'Download', url: 'https://example.test/download', retriesOnOpenFailure: true },
  },
  {
    name: 'a relaunch failure explains the error and can be closed',
    body: 'Relaunch failed — please restart manually: disk full',
    buttons: ['Copy message', CLOSE],
    show: (bridge) =>
      bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: 'disk full' }),
  },
  {
    name: 'paused updates offer a download',
    body: 'Updates paused',
    buttons: ['Download', CLOSE],
    show: (bridge) =>
      bridge.updateEvents.stuckHint({ downloadUrl: 'https://example.test/download' }),
    link: { name: 'Download', url: 'https://example.test/download' },
  },
];

function trayToast(tray: Locator, body: string): Locator {
  return tray.getByRole('dialog').filter({ hasText: body });
}

test('update notices offer their actions in the toast tray, not the corner', async () => {
  let refuseDownload = true;
  const opened = await openCornerWindow({
    answers: {
      openExternal: () => {
        if (refuseDownload) {
          refuseDownload = false;
          throw new Error('OS opener unavailable');
        }
      },
      stateQuery: () => ({
        schemaIncompatibility: {
          currentBuild: '0.9.0',
          persistedSchemaVersion: 7,
          maxSupported: 6,
        },
      }),
      resetIncompatible: () => {},
    },
  });
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const corner = page.getByTestId('corner-card-stack');
  const schema = trayToast(
    tray,
    'Your settings and recent brains were saved by a newer build than this one (v0.9.0). Reset to defaults to continue.',
  );
  await expect.element(schema).toBeVisible();
  await expectInTheToastTray(schema.element());
  expect(corner.element().contains(schema.element())).toBe(false);
  await expect.element(schema.getByRole('button', { name: CLOSE })).toBeVisible();
  await schema.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect.element(schema).not.toBeInTheDocument();
  expect(opened.bridge.requests.resetIncompatible).toBe(1);

  for (const example of examples) {
    example.show(opened.bridge);
    const shown = trayToast(tray, example.body);
    await expect.element(shown, { message: example.name }).toBeVisible();
    await expectInTheToastTray(shown.element());
    expect(corner.element().contains(shown.element()), example.name).toBe(false);
    expect(
      shown
        .getByRole('button')
        .or(shown.getByRole('link'))
        .elements()
        .map((button) => button.getAttribute('aria-label') ?? button.textContent)
        .sort(),
      example.name,
    ).toEqual([...example.buttons].sort());
    if (example.link) {
      const link = shown.getByRole('link', { name: example.link.name, exact: true });
      if (example.link.retriesOnOpenFailure) {
        await link.click();
        expect(opened.bridge.requests.openExternal).toEqual([example.link.url]);
        await expect.element(shown.getByText("Couldn't open the link.")).toBeVisible();
        await expect.element(shown.getByRole('button', { name: 'Try again' })).toBeEnabled();
      }
      await link.click();
      expect(opened.bridge.requests.openExternal.at(-1)).toBe(example.link.url);
      await expect.element(shown).not.toBeInTheDocument();
    } else if (example.buttons.includes(CLOSE)) {
      await shown.getByRole('button', { name: CLOSE }).click();
      await expect.element(shown).not.toBeInTheDocument();
    }
    opened.bridge.updateEvents.downloaded({ version: null });
    opened.bridge.updateEvents.manualCheck({ phase: 'settled' });
    await expect.element(shown).not.toBeInTheDocument();
  }
  expect(opened.bridge.requests.dismissDownloaded).toEqual(['9.9.9']);

  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  opened.bridge.updateEvents.whatsNew({
    version: '9.9.10',
    releaseUrl: 'https://example.test/releases/9.9.10',
  });
  const updated = page
    .getByRole('region', { name: 'Notificaciones', exact: true })
    .getByRole('dialog', { name: 'Actualizado a la versión 9.9.10' });
  await expect.element(updated).toBeVisible();
  await expectInTheToastTray(updated.element());
  const notes = updated.getByRole('link', { name: 'Novedades' });
  await expect.element(notes).toHaveAccessibleDescription('Se abre en tu navegador');
  await notes.click();
  expect(opened.bridge.requests.openExternal.at(-1)).toBe('https://example.test/releases/9.9.10');
  await expect.element(updated).not.toBeInTheDocument();
  expect(opened.bridge.requests.dismissWhatsNew).toContain('9.9.10');
  expect(
    document.querySelector('[data-testid="corner-card-stack-column"]')?.childElementCount,
  ).toBe(0);
});
