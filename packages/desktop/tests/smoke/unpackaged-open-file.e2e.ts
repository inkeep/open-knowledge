import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureEphemeralGitRepositories,
  findEphemeralTestBrain,
} from '../support/git-fixture.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

test.describe('unpackaged single-file open', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(TARGET.mode !== 'unpackaged', 'This regression is specific to unpackaged Electron.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('opens a standalone Markdown file in its own lone-file window', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-unpackaged-open-file-')));
    const notesDir = join(tmpHome, 'notes');
    mkdirSync(notesDir);
    const filePath = join(notesDir, 'standalone.md');
    writeFileSync(filePath, '# Ephemeral file opened\n\nA standalone note.\n');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: { TMPDIR: tmpHome, TMP: tmpHome, TEMP: tmpHome },
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome] });
    await waitForWindowByMode(app, 'main');

    await app.evaluate(({ app: electronApp }, file) => {
      electronApp.emit('open-file', { preventDefault() {} }, file);
    }, filePath);

    const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
    const session = await editor.evaluate(() => window.okDesktop?.loneFile?.session());
    if (session === undefined || session === null) {
      throw new Error('the lone-file window answered no lone-file session');
    }
    expect(session.path).toBe(filePath);
    await expect(editor.getByRole('heading', { name: 'Ephemeral file opened' })).toBeVisible({
      timeout: 30_000,
    });
    await configureEphemeralGitRepositories(
      findEphemeralTestBrain(tmpHome, session.origin),
      session.origin,
    );
  });
});
