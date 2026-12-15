import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

test.describe('Skill scope round-trip', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('project -> global -> project keeps the sidebar row clickable in one session', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-scope-roundtrip-home-'));
    seedMcpConsentComplete(tmpHome);
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-scope-roundtrip-'));
    writeFileSync(join(brainDir, 'note.md'), '# Note\n');
    mkdirSync(join(tmpHome, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(brainDir, '.claude', 'skills'), { recursive: true });

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${join(tmpHome, 'electron-userdata')}`],
        env: { OK_M6B_FORCE: '1', ...pickedFoldersEnv(brainDir) },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });

    const page = await waitForWindowByMode(app, 'main');
    const { origin: base } = await openFolderInWindow(
      page,
      brainDir,
      storedDocumentPath('note.md'),
    );

    const name = 'roundtrip-smoke';
    const marker = `Roundtrip Smoke ${Date.now()}`;
    const put = await fetch(`${base}/v1/brains/local/skills/${name}`, {
      method: 'PUT',
      headers: { 'openknowledge-connection-type': 'cli', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        frontmatter: { name, description: 'Round-trip smoke coverage.' },
        body: `# ${marker}\n`,
      }),
    });
    expect(put.status).toBe(201);

    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const trigger = sidebar
      .getByTestId('skills-dock')
      .getByRole('button', { name: 'Skills Studio', exact: true });
    await trigger.waitFor({ timeout: 10_000 });
    const row = page.locator(`[data-item-path="Brain/${name}/"]`).first();
    if (!(await row.isVisible().catch(() => false))) await trigger.click();
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
    await expect(editor.filter({ hasText: marker }).first()).toBeVisible({ timeout: 10_000 });

    const move = async (fromScope: string, toScope: string) => {
      const res = await fetch(`${base}/v1/local/skills/move-scope`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, fromScope, toScope }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
    };

    await move('brain', 'global');
    await page.locator(`[data-item-path="Global/${name}/"]`).first().waitFor({ timeout: 15_000 });
    await move('global', 'brain');
    const backRow = page.locator(`[data-item-path="Brain/${name}/"]`).first();
    await backRow.waitFor({ timeout: 15_000 });

    await backRow.click();
    await expect
      .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
        timeout: 10_000,
      })
      .toContain(name);
    await expect(editor.filter({ hasText: marker }).first()).toBeVisible({ timeout: 10_000 });
  });
});
