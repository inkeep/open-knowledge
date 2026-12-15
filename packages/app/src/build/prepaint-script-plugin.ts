import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HtmlTagDescriptor, Plugin } from 'vite';
import type { RENDERER_HTML_ENTRIES } from '../../vite.entries';
import { fillChromeTokens, GLOBALS_CSS_PATH } from './chrome-tokens-vite-plugin';

type RendererHtmlFile = (typeof RENDERER_HTML_ENTRIES)[keyof typeof RENDERER_HTML_ENTRIES];
type CloudStartupRecoveryModule = { renderCloudStartupRecovery: () => string };

export const PREPAINT_DIR = fileURLToPath(new URL('../../prepaint', import.meta.url));

export const PREPAINT_SCRIPTS = {
  'index.html': 'app-prepaint.js',
  'uninstall.html': 'uninstall-prepaint.js',
} as const satisfies Record<RendererHtmlFile, string>;

const DEV_PATH = '__ok-prepaint/';
const RECOVERY_TEMPLATE = '<template id="ok-cloud-startup-recovery"></template>';
const DEV_STARTUP_ENTRY = /<script type="module" src="([^"]+)" data-ok-startup-entry>/;

const SCRIPT_OPENING_TAG = /<script\b([^>]*)>/gi;
const SRC_ATTRIBUTE = /(?:^|\s)src\s*=/i;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

export function inlineScriptTags(html: string): string[] {
  return [...html.replace(HTML_COMMENT, '').matchAll(SCRIPT_OPENING_TAG)]
    .filter(([, attributes = '']) => !SRC_ATTRIBUTE.test(attributes))
    .map(([tag]) => tag);
}

function prepaintSource(file: string): string {
  return fillChromeTokens(readFileSync(resolve(PREPAINT_DIR, file), 'utf8'), GLOBALS_CSS_PATH);
}

function prepaintFileFor(root: string, htmlFile: string): string | undefined {
  const entry = relative(root, htmlFile).split('\\').join('/');
  return Object.hasOwn(PREPAINT_SCRIPTS, entry)
    ? PREPAINT_SCRIPTS[entry as RendererHtmlFile]
    : undefined;
}

export function prepaintScriptPlugin(): Plugin[] {
  let root = '';
  let base = '';
  let building = false;
  let recoveryRenderer: Promise<CloudStartupRecoveryModule> | undefined;
  const emitted = new Map<string, string>();
  return [
    {
      name: 'ok:prepaint-script',
      configResolved(config) {
        root = config.root;
        base = config.base;
        building = config.command === 'build';
      },
      buildStart() {
        emitted.clear();
        if (!building) return;
        for (const file of Object.values(PREPAINT_SCRIPTS)) {
          emitted.set(
            file,
            this.emitFile({ type: 'asset', name: file, source: prepaintSource(file) }),
          );
        }
      },
      configureServer(server) {
        const prefix = `${server.config.base}${DEV_PATH}`;
        server.middlewares.use((req, res, next) => {
          const file = req.url?.startsWith(prefix)
            ? req.url.slice(prefix.length).split('?')[0]
            : undefined;
          if (file === undefined || !Object.values<string>(PREPAINT_SCRIPTS).includes(file)) {
            next();
            return;
          }
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.setHeader('cache-control', 'no-cache');
          res.end(prepaintSource(file));
        });
      },
      async transformIndexHtml(html, ctx) {
        const file = prepaintFileFor(root, ctx.filename);
        if (file === undefined) return;
        const reference = emitted.get(file);
        const src = ctx.server
          ? `${ctx.server.config.base}${DEV_PATH}${file}`
          : reference && `__VITE_ASSET__${reference}__`;
        if (!src)
          throw new Error(`the pre-paint script ${file} was not emitted for ${ctx.filename}`);
        const prepaint: HtmlTagDescriptor = { tag: 'script', attrs: { src }, injectTo: 'head' };
        if (file !== PREPAINT_SCRIPTS['index.html'] || !html.includes(RECOVERY_TEMPLATE)) {
          return [prepaint];
        }

        const entry = ctx.server
          ? DEV_STARTUP_ENTRY.exec(html)?.[1]
          : ctx.chunk && `${base || './'}${ctx.chunk.fileName}`;
        if (entry === undefined) throw new Error('The app shell has no startup module');

        recoveryRenderer ??= import('tsx/esm/api')
          .then(({ tsImport }) =>
            tsImport(new URL('./cloud-startup-recovery.tsx', import.meta.url).href, {
              parentURL: import.meta.url,
              tsconfig: fileURLToPath(new URL('../../tsconfig.json', import.meta.url)),
            }),
          )
          .catch((error: unknown) => {
            recoveryRenderer = undefined;
            throw error;
          });
        const { renderCloudStartupRecovery } = await recoveryRenderer;
        return {
          html: html.replace(RECOVERY_TEMPLATE, renderCloudStartupRecovery),
          tags: [{ ...prepaint, attrs: { src, 'data-entry': entry } }],
        };
      },
    },
    {
      name: 'ok:no-inline-script',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(html, ctx) {
          const inline = inlineScriptTags(html);
          if (inline.length === 0) return;
          throw new Error(
            `${relative(root, ctx.filename)} would ship ${inline.length} inline script(s) (${inline.join(', ')}). The shell's Content-Security-Policy refuses inline scripts: put the code in a file under prepaint/ and load it from prepaint-script-plugin.ts.`,
          );
        },
      },
    },
  ];
}
