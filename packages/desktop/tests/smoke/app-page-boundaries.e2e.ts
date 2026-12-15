import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  clientVersionHeaders,
} from '@inkeep/openknowledge-core/client-version';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

test.describe('the app page in a window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('refuses injected handlers and files outside the app, keeps its policy on every document, admits its own brain requests but not image loads, and still runs previews', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-app-page-home-'));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-app-page-'));
    writeFileSync(
      join(brainDir, 'note.md'),
      [
        '# Note',
        '',
        '```html preview',
        '<div id="probe">before</div>',
        "<script>document.getElementById('probe').textContent = 'ran';</script>",
        '```',
        '',
      ].join('\n'),
    );
    const outsideFile = join(brainDir, 'outside.html');
    writeFileSync(outsideFile, '<!doctype html><p id="outside">outside</p>');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
    const page = await waitForWindowByMode(app, 'main');
    const { origin } = await openFolderInWindow(page, brainDir, storedDocumentPath('note.md'));

    await expect(page.locator('iframe[title="HTML preview"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.frameLocator('iframe[title="HTML preview"]').locator('#probe')).toHaveText(
      'ran',
    );

    const localApiUrl = new URL('/v1/local/metrics/reconciliation', origin).href;
    expect(
      await page.evaluate(async ({ url, headers }) => (await fetch(url, { headers })).status, {
        url: localApiUrl,
        headers: clientVersionHeaders({
          connectionType: 'desktop',
          runtimeVersion: CLIENT_RUNTIME_VERSION_FALLBACK,
        }),
      }),
    ).toBe(200);
    const network = await page.context().newCDPSession(page);
    const imageRequestIds = new Set<string>();
    const answeredStatuses = new Map<string, number>();
    network.on('Network.requestWillBeSent', (event) => {
      if (event.request.url === localApiUrl && event.type === 'Image')
        imageRequestIds.add(event.requestId);
    });
    network.on('Network.responseReceivedExtraInfo', (event) => {
      answeredStatuses.set(event.requestId, event.statusCode);
    });
    await network.send('Network.enable');
    await page.evaluate((url) => {
      const image = new Image();
      image.id = 'local-api-image-probe';
      image.src = url;
      document.body.append(image);
    }, localApiUrl);
    await expect
      .poll(
        () =>
          [...imageRequestIds]
            .map((requestId) => answeredStatuses.get(requestId))
            .find((status) => status !== undefined),
        {
          timeout: 30_000,
          message: "the brain's server refuses an image load from the app's page with 403",
        },
      )
      .toBe(403);
    await network.detach();
    await page.evaluate(() => document.getElementById('local-api-image-probe')?.remove());

    const handler = await page.evaluate(
      () =>
        new Promise<{ ran: boolean; directive: string }>((settle) => {
          const probe = window as Window & { injectedHandlerRan?: boolean };
          const timer = setTimeout(
            () => settle({ ran: Boolean(probe.injectedHandlerRan), directive: '' }),
            5_000,
          );
          document.addEventListener(
            'securitypolicyviolation',
            (event) => {
              clearTimeout(timer);
              settle({
                ran: Boolean(probe.injectedHandlerRan),
                directive: event.effectiveDirective,
              });
            },
            { once: true },
          );
          const host = document.createElement('div');
          host.innerHTML = '<img src="data:," alt="" onerror="window.injectedHandlerRan = true">';
          document.body.append(host);
        }),
    );
    expect(handler.ran).toBe(false);
    expect(handler.directive).toMatch(/^script-src/);

    const outside = await page.evaluate(async (url) => {
      try {
        const response = await fetch(url);
        return `status ${response.status}`;
      } catch {
        return 'refused';
      }
    }, pathToFileURL(outsideFile).href);
    expect(outside).not.toBe('status 200');

    const mainDocument = await page.evaluate(async () => {
      const response = await fetch(new URL('/INDEX.HTML', window.location.origin));
      return {
        status: response.status,
        policy: response.headers.get('content-security-policy') ?? '',
      };
    });
    expect(mainDocument.status).toBe(200);
    expect(mainDocument.policy).toMatch(/^script-src 'self'/);
  });
});
