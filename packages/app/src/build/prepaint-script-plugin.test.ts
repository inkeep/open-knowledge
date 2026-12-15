import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build, createServer } from 'vite';
import { describe, expect, test } from 'vitest';
import { CHROME_BG_DARK, CHROME_BG_LIGHT } from '../../../core/src/constants/chrome.ts';
import { RENDERER_HTML_ENTRIES } from '../../vite.entries.ts';
import { inlineScriptTags, PREPAINT_DIR, prepaintScriptPlugin } from './prepaint-script-plugin.ts';

const APP_ROOT = resolve(import.meta.dirname, '../..');

const SHELL = [
  '<!doctype html><html lang="en"><head>',
  '<meta name="theme-color" content="#ffffff" />',
  '<title>Fixture</title>',
  '</head><body><div id="root"></div>',
  '<script type="module" src="/main.js"></script>',
  '</body></html>',
].join('\n');

function fixtureRoot(onTestFinished: (fn: () => void) => void, html = SHELL): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-prepaint-plugin-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'index.html'), html);
  writeFileSync(join(root, 'uninstall.html'), SHELL);
  writeFileSync(join(root, 'main.js'), 'document.body.dataset.booted = "1";\n');
  return root;
}

async function buildFixture(root: string, base: string, page = 'index.html'): Promise<string> {
  await build({
    configFile: false,
    root,
    base,
    logLevel: 'silent',
    publicDir: false,
    plugins: [prepaintScriptPlugin()],
    build: {
      outDir: join(root, 'dist'),
      emptyOutDir: true,
      rolldownOptions: {
        input: Object.values(RENDERER_HTML_ENTRIES).map((entry) => join(root, entry)),
      },
    },
  });
  return readFileSync(join(root, 'dist', page), 'utf8');
}

function classicScriptSources(html: string): string[] {
  return [...html.matchAll(/<script\b([^>]*)>/g)]
    .map(([, attributes = '']) => attributes)
    .filter((attributes) => !/\btype\s*=/.test(attributes))
    .map((attributes) => /\bsrc="([^"]+)"/.exec(attributes)?.[1] ?? '');
}

describe('inlineScriptTags', () => {
  test('finds every script element that carries its code in the page', () => {
    expect(
      inlineScriptTags(
        [
          '<script>window.a = 1</script>',
          '<script type="module">import "./x.js"</script>',
          '<script data-src="/x.js">window.b = 1</script>',
          '<SCRIPT nonce="n">window.c = 1</SCRIPT>',
        ].join('\n'),
      ),
    ).toEqual([
      '<script>',
      '<script type="module">',
      '<script data-src="/x.js">',
      '<SCRIPT nonce="n">',
    ]);
  });

  test('passes scripts loaded from a file, commented-out scripts and noscript', () => {
    expect(
      inlineScriptTags(
        [
          '<script src="./assets/app-prepaint-abc.js"></script>',
          '<script type="module" crossorigin src="./assets/index-abc.js"></script>',
          '<script\nsrc="/x.js"></script>',
          '<!-- <script>window.d = 1</script> -->',
          '<noscript>JavaScript is off</noscript>',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  test('no renderer page carries an inline script in its source', () => {
    const pages = Object.values(RENDERER_HTML_ENTRIES);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const html = readFileSync(join(APP_ROOT, page), 'utf8');
      expect(html, page).toContain('<head>');
      expect(inlineScriptTags(html), page).toEqual([]);
    }
  });
});

describe('prepaintScriptPlugin in a build', () => {
  test.for(['/', './'])(
    'with base %s the shell loads its pre-paint script from a hashed file that runs before the app',
    async (base, { onTestFinished }) => {
      const root = fixtureRoot(onTestFinished);
      const html = await buildFixture(root, base);
      expect(inlineScriptTags(html)).toEqual([]);
      const sources = classicScriptSources(html);
      expect(sources).toHaveLength(1);
      const src = sources[0] ?? '';
      expect(src).toMatch(
        new RegExp(`^${base.replace('.', '\\.')}assets/app-prepaint-[\\w-]{8}\\.js$`),
      );
      expect(html.indexOf(src)).toBeLessThan(html.indexOf('</head>'));
      expect(html.indexOf(src)).toBeGreaterThan(html.indexOf('name="theme-color"'));
      const emitted = readFileSync(join(root, 'dist', src.slice(base.length)), 'utf8');
      expect(emitted).toContain(`'${CHROME_BG_DARK}'`);
      expect(emitted).toContain(`'${CHROME_BG_LIGHT}'`);
      expect(emitted).not.toMatch(/__OK_(CHROME|SIDEBAR|CANVAS)_BG_/);
      expect(emitted).toContain("localStorage.getItem('ok-theme-v1')");
    },
  );

  test('the uninstall page loads its own pre-paint script', async ({ onTestFinished }) => {
    const root = fixtureRoot(onTestFinished);
    const html = await buildFixture(root, './', 'uninstall.html');
    expect(inlineScriptTags(html)).toEqual([]);
    const [src = ''] = classicScriptSources(html);
    expect(src).toMatch(/^\.\/assets\/uninstall-prepaint-[\w-]{8}\.js$/);
    expect(readFileSync(join(root, 'dist', src), 'utf8')).toContain("get('theme') === 'dark'");
  });

  test('a page that would ship an inline script fails the build', async ({ onTestFinished }) => {
    const root = fixtureRoot(
      onTestFinished,
      SHELL.replace('</head>', '<script>window.inline = true</script></head>'),
    );
    await expect(buildFixture(root, '/')).rejects.toThrow(
      /index\.html would ship 1 inline script\(s\) \(<script>\)/,
    );
  });
});

describe('prepaintScriptPlugin in the dev server', () => {
  test('the page loads the pre-paint script with its tokens filled from the dev server', async ({
    onTestFinished,
  }) => {
    const root = fixtureRoot(onTestFinished);
    const server = await createServer({
      configFile: false,
      root,
      logLevel: 'silent',
      publicDir: false,
      plugins: [prepaintScriptPlugin()],
      server: { port: 0, host: '127.0.0.1', ws: false },
    });
    onTestFinished(() => server.close());
    await server.listen();
    const origin = server.resolvedUrls?.local[0];
    if (origin === undefined) throw new Error('the dev server reported no local address');
    const html = await (await fetch(origin)).text();
    const src = classicScriptSources(html).find((source) => source.includes('prepaint'));
    expect(src).toBe('/__ok-prepaint/app-prepaint.js');
    const script = await fetch(new URL(src ?? '', origin));
    expect(script.headers.get('content-type')).toMatch(/^text\/javascript/);
    const body = await script.text();
    expect(body).toBe(
      readFileSync(join(PREPAINT_DIR, 'app-prepaint.js'), 'utf8')
        .replaceAll('__OK_CHROME_BG_DARK__', CHROME_BG_DARK)
        .replaceAll('__OK_CHROME_BG_LIGHT__', CHROME_BG_LIGHT),
    );
  });
});
