import { isAbsolute, relative, sep } from 'node:path';
import type { Plugin } from 'vite';
import { PREBUILT_MODULE_CHUNKS } from './prebuilt-dev-contract';

export function prebuiltModuleChunksPlugin(appRoot: string): Plugin {
  return {
    name: 'ok:prebuilt-module-chunks',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = new Map<string, string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of output.moduleIds) {
          const queryAt = id.indexOf('?');
          const path = queryAt === -1 ? id : id.slice(0, queryAt);
          if (!isAbsolute(path)) continue;
          const file = relative(appRoot, path).split(sep).join('/');
          if (file.startsWith('../')) continue;
          const source = queryAt === -1 ? file : `${file}${id.slice(queryAt)}`;
          const carrier = chunks.get(source);
          if (carrier !== undefined && carrier !== output.fileName) {
            this.error(`${source} is bundled into both ${carrier} and ${output.fileName}`);
          }
          chunks.set(source, output.fileName);
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: PREBUILT_MODULE_CHUNKS,
        source: `${JSON.stringify(Object.fromEntries([...chunks].sort()), null, 1)}\n`,
      });
    },
  };
}
