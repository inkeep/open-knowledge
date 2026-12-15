import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const DARWIN = process.platform === 'darwin';

test('discovery returns the registered Mac handler name and recognizes an absent scheme', async ({
  captureStderrFor,
}) => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'This case checks the handler registered with macOS.');
  test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
  const target = resolveDesktopTarget();
  expect(target.exists).toBe(true);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-protocol-home-')));
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      localHostSandbox: true,
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  const page = await waitForWindowByMode(app, 'main');
  const name = await app.evaluate(
    async ({ app }) => (await app.getApplicationInfoForProtocol('https://')).name,
  );
  expect(name).not.toBe('');
  const lookup = (scheme: string) =>
    page.evaluate((scheme) => window.okDesktop?.shell.detectProtocol(scheme), scheme);
  expect(await lookup('https')).toEqual({ installed: true, displayName: name });
  expect(await lookup(`ok-unregistered-${randomUUID()}`)).toEqual({ installed: false });
});
