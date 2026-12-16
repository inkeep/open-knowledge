import { isBuiltin } from 'node:module';
import type { TsdownPlugin } from 'tsdown';

export function disallowedLibraryImports(
  imports: Iterable<string>,
  nativeAddons: readonly string[],
): string[] {
  return [...new Set(imports)]
    .filter(
      (id) =>
        !isBuiltin(id) && !nativeAddons.some((addon) => id === addon || id.startsWith(`${addon}/`)),
    )
    .sort();
}

export function libraryBundleGuard(nativeAddons: readonly string[]): TsdownPlugin {
  return {
    name: 'library-bundle-imports',
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find(
        (output) => output.type === 'chunk' && output.isEntry && output.name === 'index',
      );
      if (entry?.type !== 'chunk') throw new Error('Missing CLI library entry');
      const chunks = new Set<string>();
      const externals = new Set<string>();
      const visit = (name: string): void => {
        if (chunks.has(name)) return;
        const chunk = bundle[name];
        if (chunk?.type !== 'chunk') {
          externals.add(name);
          return;
        }
        chunks.add(name);
        for (const imported of [...chunk.imports, ...chunk.dynamicImports]) visit(imported);
      };
      visit(entry.fileName);
      const violations = disallowedLibraryImports(externals, nativeAddons);
      if (violations.length > 0)
        throw new Error(
          `CLI library imports packages outside Node built-ins and its native addons: ${violations.join(', ')}. ` +
            'Code reachable from src/index.ts must import @inkeep/openknowledge-server/cli-support, not the server root.',
        );
    },
  };
}
