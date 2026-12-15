import { relative } from 'node:path';
import type { TsdownPlugin } from 'tsdown';

const forbidden = [
  /(?:^|\/)@modelcontextprotocol\//,
  /(?:^|\/)@napi-rs\/keyring(?:\/|$)/,
  /packages\/(?:core|server|node-sqlite-host)\/(?:src|dist)\/(?:index|server|host|main)\.[cm]?[jt]s$/,
  /packages\/server\/(?:src|dist)\/(?:bash\/|mcp\/brain\/(?:handler|tools\/)|(?:storage|brain)-runtime|brain-mcp\.mjs$)/,
  /packages\/cli\/src\/commands\/start\.ts$/,
  /packages\/core\/(?:src|dist)\/(?:markdown\/)?(?:html-to-mdast|html-to-markdown)(?:-[\w-]+)?\.[cm]?[jt]s$/,
  /packages\/cli\/src\/brain\/convert\.private\.ts$/,
  /(?:^|\/)(?:turndown|happy-dom|jsdom)(?:\/|$)/,
];

export function assertLeanBrainModules(modules: readonly string[]): void {
  const violations = modules.filter((id) => forbidden.some((pattern) => pattern.test(id)));
  if (violations.length > 0)
    throw new Error(`Forbidden eager project CLI dependencies:\n${violations.join('\n')}`);
}

export function brainBundleGuard(): TsdownPlugin {
  return {
    name: 'brain-bundle-eager-graph',
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find(
        (output) => output.type === 'chunk' && output.isEntry && output.name === 'openknowledge',
      );
      if (entry?.type !== 'chunk') throw new Error('Missing Cloud project CLI entry');
      const chunks = new Set<string>();
      const modules = new Set<string>();
      const externals = new Set<string>();
      const visit = (name: string): void => {
        if (chunks.has(name)) return;
        const chunk = bundle[name];
        if (chunk?.type !== 'chunk') {
          externals.add(name);
          return;
        }
        chunks.add(name);
        for (const id of Object.keys(chunk.modules)) modules.add(id);
        for (const imported of chunk.imports) visit(imported);
      };
      visit(entry.fileName);
      assertLeanBrainModules([...modules, ...externals]);
      const nonBuiltin = [...externals].filter((id) => !id.startsWith('node:'));
      if (nonBuiltin.length > 0)
        throw new Error(`Unbundled eager project CLI dependencies: ${nonBuiltin.join(', ')}`);
      this.emitFile({
        type: 'asset',
        fileName: 'project-graph.json',
        source: JSON.stringify(
          {
            entry: entry.fileName,
            eagerChunks: [...chunks].sort(),
            eagerModules: [...modules].map((id) => relative(process.cwd(), id)).sort(),
            externals: [...externals].sort(),
            chunks: Object.values(bundle).flatMap((item) =>
              item.type === 'chunk'
                ? [
                    {
                      file: item.fileName,
                      imports: item.imports,
                      dynamicImports: item.dynamicImports,
                      bytes: Buffer.byteLength(item.code),
                    },
                  ]
                : [],
            ),
          },
          null,
          2,
        ),
      });
    },
  };
}
