import type { Plugin } from 'vite';

type BundleItem =
  | {
      type: 'chunk';
      fileName: string;
      isEntry: boolean;
      imports: readonly string[];
      code: string;
    }
  | { type: 'asset'; fileName: string };

export interface OversizedStartupChunk {
  fileName: string;
  sizeKb: number;
}

export interface StartupChunkSizeOptions {
  limitKb: number;
}

export function collectStartupChunkFileNames(
  bundle: Readonly<Record<string, BundleItem>>,
): Set<string> {
  const startup = new Set<string>();
  const pending: string[] = [];
  for (const item of Object.values(bundle)) {
    if (item.type === 'chunk' && item.isEntry) pending.push(item.fileName);
  }
  while (pending.length > 0) {
    const fileName = pending.pop();
    if (fileName === undefined || startup.has(fileName)) continue;
    const item = bundle[fileName];
    if (item?.type !== 'chunk') continue;
    startup.add(fileName);
    pending.push(...item.imports);
  }
  return startup;
}

export function findOversizedStartupChunks(
  bundle: Readonly<Record<string, BundleItem>>,
  { limitKb }: StartupChunkSizeOptions,
): OversizedStartupChunk[] {
  const encoder = new TextEncoder();
  const oversized: OversizedStartupChunk[] = [];
  for (const fileName of collectStartupChunkFileNames(bundle)) {
    const item = bundle[fileName];
    if (item?.type !== 'chunk') continue;
    const sizeKb = encoder.encode(item.code).byteLength / 1000;
    if (sizeKb > limitKb) oversized.push({ fileName, sizeKb });
  }
  return oversized.sort((a, b) => b.sizeKb - a.sizeKb);
}

export function startupChunkSizePlugin(options: StartupChunkSizeOptions): Plugin {
  return {
    name: 'ok:startup-chunk-size',
    apply: 'build',
    writeBundle(_outputOptions, bundle) {
      for (const { fileName, sizeKb } of findOversizedStartupChunks(bundle, options)) {
        this.warn(
          `${fileName} is ${sizeKb.toFixed(2)} kB after minification, over the ${options.limitKb} kB limit for chunks loaded at startup (an entry or its static imports). Move non-startup code behind a dynamic import or into its own vendor chunk.`,
        );
      }
    },
  };
}
