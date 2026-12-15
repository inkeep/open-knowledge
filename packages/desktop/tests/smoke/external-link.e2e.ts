import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

test.describe('external-link safety-net delegation', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('window.open(https://...) routes to shell.openExternal via safety net', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-external-link-'));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-external-link-home-'));
    mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
    writeFileSync(
      join(brainDir, '.openknowledge', 'config.yml'),
      "content:\n  include: ['**/*.md']\n  exclude: []\n",
    );
    writeFileSync(
      join(brainDir, 'doc.md'),
      '# External Link Test\n\n[GitHub](https://github.com)\n',
    );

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

    await app.evaluate(({ shell }) => {
      const calls: string[] = [];
      const g = globalThis as unknown as Record<string, unknown>;
      g.__okExternalCalls = calls;
      g.__okOriginalOpenExternal = shell.openExternal.bind(shell);
      (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = (
        url: string,
      ) => {
        calls.push(url);
        return Promise.resolve();
      };
    });

    const editorPage = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(editorPage, brainDir, storedDocumentPath('doc.md'));
    await expect(editorPage.getByRole('heading', { name: 'External Link Test' })).toBeVisible({
      timeout: 30_000,
    });

    await editorPage.evaluate(() => {
      window.open('https://github.com/inkeep/openknowledge', '_blank', 'noopener,noreferrer');
    });

    await expect(async () => {
      const calls = await app.evaluate(() => {
        const g = globalThis as unknown as { __okExternalCalls?: string[] };
        return g.__okExternalCalls ?? [];
      });
      expect(calls).toContain('https://github.com/inkeep/openknowledge');
    }).toPass({ timeout: 15_000 });

    await editorPage.evaluate(async () => {
      type Bridge = { shell: { openExternal: (url: string) => Promise<void> } };
      const bridge = (window as unknown as { okDesktop?: Bridge }).okDesktop;
      if (!bridge?.shell?.openExternal) {
        throw new Error('window.okDesktop.shell.openExternal missing — bridge not loaded');
      }
      await bridge.shell.openExternal('https://docs.example.com/help');
    });

    await expect(async () => {
      const callsAfterBridge = await app.evaluate(() => {
        const g = globalThis as unknown as { __okExternalCalls?: string[] };
        return g.__okExternalCalls ?? [];
      });
      expect(callsAfterBridge).toContain('https://docs.example.com/help');
    }).toPass({ timeout: 15_000 });
  });
});
