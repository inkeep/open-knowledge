import { stripVTControlCharacters } from 'node:util';
import type { Logger, Plugin } from 'vite';
import type { Vitest } from 'vitest/node';
import { BROWSER_RENDERER_INCLUDES } from './browser-renderer-includes.generated.ts';

export const EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE = [
  '@inkeep/openknowledge-core > @orpc/client',
  '@inkeep/openknowledge-core > @orpc/client/plugins',
  '@inkeep/openknowledge-core > @orpc/contract',
  '@inkeep/openknowledge-core > @orpc/contract/plugins',
  '@inkeep/openknowledge-core > @orpc/openapi',
  '@inkeep/openknowledge-core > @orpc/openapi/fetch',
  '@inkeep/openknowledge-core > diff-match-patch',
  '@inkeep/openknowledge-core > file-type',
  '@inkeep/openknowledge-core > file-type > token-types > ieee754',
  '@inkeep/openknowledge-core > micromark > debug',
  '@inkeep/openknowledge-core > mrmime',
  '@inkeep/openknowledge-core > remark-frontmatter > micromark-extension-frontmatter > fault > format',
  '@inkeep/openknowledge-core > remark-parse',
  '@inkeep/openknowledge-core > remend',
  '@inkeep/openknowledge-core > unified > extend',
  '@testing-library/react',
  '@testing-library/user-event',
  '@tiptap/react > use-sync-external-store/shim',
  '@tiptap/starter-kit',
  '@u-wave/react-vimeo > prop-types',
  'axe-core',
  'yaml',
] as const;

const LISTED_FIXTURE_DEPENDENCY = '@codemirror/legacy-modes/mode/toml';

export const BROWSER_OPTIMIZE_DEPS_INCLUDE = [
  ...new Set([
    ...BROWSER_RENDERER_INCLUDES,
    ...EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE,
    LISTED_FIXTURE_DEPENDENCY,
  ]),
];

const OPTIMIZED = /(?:new )?dependenc(?:y|ies) optimized: (.+)$/;
const RELOADING = /optimized dependencies changed\. reloading/;

export function describeDependencyReload(dependencies: readonly string[]): string {
  const named =
    dependencies.length > 0 ? `: ${dependencies.join(', ')}` : ', which the Vite log above names';
  return [
    `The browser tier needed dependencies outside its initial bundle${named}.`,
    'Vite bundled them mid-run and reloaded the page, which can fail, hang or rerun tests for no product reason.',
    'For a literal renderer import, run node scripts/check-browser-optimizer-includes.mjs --write from the workspace root. If it is still missing, check the renderer inventory.',
    'For an import the inventory cannot see, add the exact ID or owner-qualified selector to EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE in packages/app/tests/foundation/browser-dependency-optimizer.ts.',
    'The main vitest.browser.config.ts warms lazyWithPreload and lazyModule targets before the tests. A dependency can also come from one of those modules.',
  ].join('\n');
}

export function dependencyReloadGuard(): Plugin {
  let vitest: Vitest | undefined;
  let discovered: string[] = [];
  const observe = (message: string) => {
    const text = stripVTControlCharacters(message);
    const optimized = OPTIMIZED.exec(text);
    if (optimized?.[1]) {
      for (const name of optimized[1].split(', ')) {
        if (!discovered.includes(name)) discovered.push(name);
      }
    }
    if (!RELOADING.test(text)) return;
    const reload = new Error(describeDependencyReload(discovered));
    discovered = [];
    if (vitest === undefined) throw reload;
    vitest.state.catchError(reload, 'Unhandled Error');
  };
  return {
    name: 'ok:browser-dependency-reload-guard',
    configureVitest(context) {
      vitest = context.vitest;
    },
    configResolved(config) {
      const logger: Logger = config.logger;
      const info = logger.info.bind(logger);
      const warn = logger.warn.bind(logger);
      logger.info = (message, options) => {
        info(message, options);
        observe(message);
      };
      logger.warn = (message, options) => {
        warn(message, options);
        observe(message);
      };
    },
  };
}
