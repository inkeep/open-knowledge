import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  registerAttachmentAgent,
  seedAttachmentAgent,
} from './_helpers/chat-attachments.test-helper';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-home-chat-md-link-')));
  const home = join(root, 'home');
  const backup = join(root, 'OK backup');
  mkdirSync(home);
  mkdirSync(backup);
  const report = join(backup, 'migration-report.md');
  writeFileSync(report, '# Migration report\n\nEvery page moved.\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  seedAttachmentAgent(
    agentDefinitionsDir,
    join(root, 'outside'),
    `Done. [Final migration report](<${report}>) is in the backup folder.`,
  );
  seedMcpConsentComplete(home);
  return { root, home, agentsFile: join(agentDefinitionsDir, 'acp-agents.json') };
}

test.describe('a Home chat link to a Markdown file outside every brain', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(WINDOWS, 'Full-path chat links are supported on macOS and Linux only.');
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test('opens the file in a single-file window', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const app = await launchDesktopInHome(
      seeded.home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
        env: {
          OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile,
          TMPDIR: seeded.root,
          TMP: seeded.root,
          TEMP: seeded.root,
        },
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      }),
    );
    captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
    unregisteredSeeds.delete(seeded);
    const page = await waitForWindowByMode(app, 'main');
    const panel = page.locator('[data-agents-panel-mount]');
    const composer = page.getByTestId('home-composer');
    await expect(composer).toBeVisible({ timeout: 60_000 });
    await registerAttachmentAgent(page);
    const ask = composer.getByRole('textbox');
    await ask.fill('Migrate my brain');
    await ask.press('Enter');
    await expect(panel).not.toHaveAttribute('inert', { timeout: 60_000 });
    const link = panel.getByRole('link', { name: 'Final migration report' });
    await expect(link).toBeVisible({ timeout: 120_000 });

    await link.click();

    const note = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
    await expect(note.getByRole('heading', { name: 'Migration report' })).toBeVisible({
      timeout: 45_000,
    });
  });
});
