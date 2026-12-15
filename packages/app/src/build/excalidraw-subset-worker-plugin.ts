import type { Plugin } from 'vite';

type BundleItem =
  | { type: 'chunk'; fileName: string; imports: readonly string[]; moduleIds: readonly string[] }
  | { type: 'asset'; fileName: string };

const SUBSET_WORKER_MODULE =
  /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/](?:prod|dev)[\\/]subset-worker\.chunk\.js$/;
const EXCALIDRAW_ENTRY_MODULE =
  /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/](?:prod|dev)[\\/]index\.js$/;

export function findExcalidrawSubsetWorkerProblem(
  bundle: Readonly<Record<string, BundleItem>>,
): string | undefined {
  const worker = Object.values(bundle).find(
    (item) => item.type === 'chunk' && item.moduleIds.some((id) => SUBSET_WORKER_MODULE.test(id)),
  );
  if (worker === undefined) {
    return "no chunk holds @excalidraw/excalidraw's dist/prod or dist/dev subset-worker.chunk.js";
  }
  const reached = new Set<string>();
  const pending = [worker.fileName];
  while (pending.length > 0) {
    const fileName = pending.pop();
    if (fileName === undefined || reached.has(fileName)) continue;
    reached.add(fileName);
    const item = bundle[fileName];
    if (item?.type !== 'chunk') continue;
    if (item.moduleIds.some((id) => EXCALIDRAW_ENTRY_MODULE.test(id))) {
      return `the Excalidraw subset worker ${worker.fileName} reaches ${item.fileName} through static imports, and that chunk holds Excalidraw's entry module, so the worker loads the main bundle and fails on document. Update the excalidraw-worker-runtime chunk group in vite.config.ts to the chunks Excalidraw's subset-worker.chunk.js imports.`;
    }
    pending.push(...item.imports);
  }
  return undefined;
}

export function excalidrawSubsetWorkerPlugin(): Plugin {
  return {
    name: 'ok:excalidraw-subset-worker',
    apply: 'build',
    generateBundle(_outputOptions, bundle) {
      const problem = findExcalidrawSubsetWorkerProblem(bundle);
      if (problem !== undefined) this.error(problem);
    },
  };
}
