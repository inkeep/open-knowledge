import { createRequire } from 'node:module';
import type { Plugin } from 'vite';

const markdownRequire = createRequire(new URL('../core/package.json', import.meta.url));
const DECODER = 'decode-named-character-reference';
const domFreeDecoder = markdownRequire.resolve(DECODER);

export function devDomFreeParserAliasPlugin(): Plugin {
  return {
    name: 'ok:dev-dom-free-parser-alias',
    apply: 'serve',
    config: () => ({
      resolve: {
        alias: [{ find: /^decode-named-character-reference$/, replacement: domFreeDecoder }],
      },
    }),
  };
}

export function workerDomFreeParserPlugin(): Plugin {
  return {
    name: 'ok:worker-dom-free-parser',
    enforce: 'pre',
    resolveId: (source) => (source === DECODER ? domFreeDecoder : null),
  };
}
