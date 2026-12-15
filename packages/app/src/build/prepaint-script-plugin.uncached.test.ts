import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type ConfigEnv, createServer, type InlineConfig } from 'vite';
import { expect, test } from 'vitest';
import { CHROME_BG_DARK, CHROME_BG_LIGHT } from '../../../core/src/constants/chrome.ts';

test('serves the prepaint script when Electron Vite bundles the renderer config', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'ok-bundled-prepaint-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, 'electron.vite.config.mts');
  const pluginPath = fileURLToPath(new URL('./prepaint-script-plugin.ts', import.meta.url));
  writeFileSync(
    configPath,
    `import { prepaintScriptPlugin } from ${JSON.stringify(pluginPath)};
export default { renderer: { plugins: prepaintScriptPlugin() } };`,
  );
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><head></head><body></body></html>');

  const desktopPackage = new URL('../../../desktop/package.json', import.meta.url);
  symlinkSync(
    fileURLToPath(new URL('node_modules', desktopPackage)),
    join(root, 'node_modules'),
    'junction',
  );
  const requireFromDesktop = createRequire(desktopPackage);
  const loaderUrl = pathToFileURL(requireFromDesktop.resolve('electron-vite'));
  const {
    loadConfigFromFile,
  }: {
    loadConfigFromFile(
      env: ConfigEnv,
      file: string,
    ): Promise<{ config: { renderer: InlineConfig } }>;
  } = await import(loaderUrl.href);
  const { config } = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    configPath,
  );
  const server = await createServer({
    ...config.renderer,
    root,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    server: { port: 0, host: '127.0.0.1', ws: false },
  });
  onTestFinished(() => server.close());
  await server.listen();
  const origin = server.resolvedUrls?.local[0];
  if (origin === undefined) throw new Error('the dev server reported no local address');

  const scriptPath = '/__ok-prepaint/app-prepaint.js';
  const page = await fetch(origin);
  expect(await page.text()).toContain(`src="${scriptPath}"`);
  const script = await fetch(new URL(scriptPath, origin));
  const body = await script.text();
  expect(script.status, body).toBe(200);
  expect(script.headers.get('content-type')).toMatch(/^text\/javascript/);
  expect(body).toContain("localStorage.getItem('ok-theme-v1')");
  expect(body).toContain(`'${CHROME_BG_DARK}'`);
  expect(body).toContain(`'${CHROME_BG_LIGHT}'`);
});
