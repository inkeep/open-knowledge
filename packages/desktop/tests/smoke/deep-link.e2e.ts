import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { brainOpenLink } from './_helpers/app-product.ts';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
import { expectCaptureHomeMatchesProcess } from './_helpers/capture-home.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { openNativeDeepLink } from './_helpers/native-deep-link.test-helper.ts';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const DARWIN = process.platform === 'darwin';

async function followLinkIntoShownBrain(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  files: Readonly<Record<string, string>>,
  doc: DocumentPath,
): Promise<Page> {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-deep-link-home-')));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-deep-link-')));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(brainDir, name)), { recursive: true });
    writeFileSync(join(brainDir, name), body);
  }

  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${join(tmpHome, 'electron-userdata')}`],
      timeout: 30_000,
      env: pickedFoldersEnv(brainDir),
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
  await expectCaptureHomeMatchesProcess(app);

  const page = await waitForWindowByMode(app, 'main');
  const { brainId } = await openFolderInWindow(page, brainDir);
  await openNativeDeepLink(app, brainOpenLink(brainDir, doc), test.info().timeout);

  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).hash), {
      timeout: 15_000,
      message: 'the window showing the brain never moved to the linked document',
    })
    .toBe(`#/${doc}`);
  expect(localBrainShownAt(page.url())).toBe(brainId);
  return page;
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('deep-link warm-start smoke (M4 US-009 / AC7)', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'This smoke delivers the link through macOS open(1) and Launch Services.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('open(1) shell-out post-launch moves the window showing the brain to the linked file path', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const page = await followLinkIntoShownBrain(
      captureStderrFor,
      {
        'start.md': '# Start Doc\n\nWhere the window starts.\n',
        'target.md': '# Target Doc\n\nDeep-link smoke content.\n',
      },
      storedDocumentPath('target.md'),
    );
    await expect(page.getByRole('heading', { name: 'Target Doc' })).toBeVisible({
      timeout: 30_000,
    });
  });

  test('open(1) shell-out with a nested documentPath round-trips the encoded slash into the window showing the brain', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const page = await followLinkIntoShownBrain(
      captureStderrFor,
      {
        'start.md': '# Start Doc\n\nWhere the window starts.\n',
        'notes/meeting.md': '# Meeting Notes\n\nNested doc smoke.\n',
      },
      storedDocumentPath('notes/meeting.md'),
    );
    await expect(page.getByRole('heading', { name: 'Meeting Notes' })).toBeVisible({
      timeout: 30_000,
    });
  });
});
