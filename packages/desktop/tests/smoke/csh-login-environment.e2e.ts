import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_VARIANT_BUILD } from './_helpers/app-product';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { CREDENTIAL_SEED_ENV } from './_helpers/desktop-target';
import {
  desktopLaunchOptions,
  NOBODY_SIGNED_IN_SEED,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';
const TCSH_AVAILABLE = existsSync('/bin/tcsh');
const unregisteredHomes = new Set<string>();

test.describe('C shell login environment', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(WINDOWS, 'Requires a Unix shell.');
  test.skip(!TCSH_AVAILABLE, 'Requires /bin/tcsh.');
  test.skip(!CLOUD_VARIANT_BUILD, 'Requires a Cloud-channel build.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test.afterEach(async () => {
    await stopBackgroundHostsBeforeRemoving([...unregisteredHomes]);
    for (const home of unregisteredHomes) rmSync(home, { recursive: true, force: true });
    unregisteredHomes.clear();
  });

  test('desktop applies the socket from the login profile at startup', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-csh-login-')));
    unregisteredHomes.add(home);
    writeFileSync(join(home, '.cshrc'), 'setenv SSH_AUTH_SOCK "$HOME/rc"\n');
    writeFileSync(join(home, '.login'), 'setenv SSH_AUTH_SOCK "$SSH_AUTH_SOCK-login"\n');
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: {
          HOME: home,
          SHELL: '/bin/tcsh',
          SSH_AUTH_SOCK: join(home, 'inherited'),
          CODEX_HOME: join(home, '.codex'),
          OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          [CREDENTIAL_SEED_ENV]: NOBODY_SIGNED_IN_SEED,
          TMPDIR: home,
        },
        localHostSandbox: true,
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    unregisteredHomes.delete(home);
    await waitForWindowByMode(app, 'main');
    expect(await app.evaluate(() => process.env.SSH_AUTH_SOCK)).toBe(join(home, 'rc-login'));
  });
});
