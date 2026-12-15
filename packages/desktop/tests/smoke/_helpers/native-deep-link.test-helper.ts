import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { type ElectronApplication, expect } from '@playwright/test';

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export async function openNativeDeepLink(
  app: ElectronApplication,
  url: string,
  boundMs: number,
): Promise<void> {
  const executable = await app.evaluate(() => process.execPath);
  const bundlePath = dirname(dirname(dirname(executable)));
  execFileSync(LSREGISTER, ['-u', bundlePath], { stdio: 'pipe', timeout: boundMs });
  const forcedHandler = await app.evaluate(
    ({ app }, url) => app.getApplicationNameForProtocol(url),
    url,
  );
  expect(forcedHandler).toBe('');
  execFileSync(LSREGISTER, ['-f', bundlePath], { stdio: 'pipe', timeout: boundMs });
  const registered = await app.evaluate(
    ({ app }, scheme) => app.setAsDefaultProtocolClient(scheme),
    new URL(url).protocol.slice(0, -1),
  );
  expect(registered).toBe(true);
  const handlerPath = await app.evaluate(
    async ({ app }, url) => (await app.getApplicationInfoForProtocol(url)).path,
    url,
  );
  expect(realpathSync.native(handlerPath)).toBe(realpathSync.native(bundlePath));
  execFileSync('/usr/bin/open', ['-g', url], { stdio: 'pipe', timeout: boundMs });
}
