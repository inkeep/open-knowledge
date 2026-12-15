import { describe, expect, test } from 'vitest';
import { findExcalidrawSubsetWorkerProblem } from './excalidraw-subset-worker-plugin.ts';

const DIST = '/repo/node_modules/@excalidraw/excalidraw/dist';

function chunk(fileName: string, moduleIds: string[], imports: string[] = []) {
  return { type: 'chunk' as const, fileName, moduleIds, imports };
}

function bundleOf(...items: Array<ReturnType<typeof chunk>>) {
  return Object.fromEntries(items.map((item) => [item.fileName, item]));
}

const FLAVOURS = [
  {
    flavour: 'prod',
    subset: 'chunk-Z5NKEFVG.js',
    runtime: ['chunk-A66AFZZU.js', 'chunk-SRAX5OIU.js'],
  },
  {
    flavour: 'dev',
    subset: 'chunk-6JJSWC4C.js',
    runtime: ['chunk-XDFCUUT6.js', 'chunk-Y3BTNZQY.js'],
  },
];

describe('findExcalidrawSubsetWorkerProblem', () => {
  test.each(FLAVOURS)(
    'passes a $flavour subset worker whose static imports stay clear of the Excalidraw entry chunk',
    ({ flavour, subset, runtime }) => {
      const dir = `${DIST}/${flavour}`;
      const bundle = bundleOf(
        chunk('subset-worker.js', [`${dir}/subset-worker.chunk.js`], ['subset.js', 'runtime.js']),
        chunk('subset.js', [`${dir}/${subset}`], ['runtime.js']),
        chunk(
          'runtime.js',
          runtime.map((name) => `${dir}/${name}`),
        ),
        chunk('excalidraw.js', [`${dir}/index.js`], ['runtime.js', 'editor.js']),
        chunk('editor.js', ['/repo/packages/app/src/components/EditorToolbar.tsx']),
      );
      expect(findExcalidrawSubsetWorkerProblem(bundle)).toBeUndefined();
    },
  );

  test.each(FLAVOURS)(
    'names the chunk when a $flavour worker reaches the Excalidraw entry through another chunk',
    ({ flavour, subset, runtime }) => {
      const dir = `${DIST}/${flavour}`;
      const bundle = bundleOf(
        chunk('subset-worker.js', [`${dir}/subset-worker.chunk.js`], ['subset.js']),
        chunk('subset.js', [`${dir}/${subset}`], ['excalidraw.js']),
        chunk('excalidraw.js', [`${dir}/index.js`, `${dir}/${runtime[0]}`], ['editor.js']),
        chunk(
          'editor.js',
          ['/repo/packages/app/src/components/EditorToolbar.tsx'],
          ['excalidraw.js'],
        ),
      );
      expect(findExcalidrawSubsetWorkerProblem(bundle)).toContain(
        'subset-worker.js reaches excalidraw.js through static imports',
      );
    },
  );

  test('reports a bundle with no subset worker chunk', () => {
    const bundle = bundleOf(chunk('excalidraw.js', [`${DIST}/prod/index.js`]));
    expect(findExcalidrawSubsetWorkerProblem(bundle)).toContain('no chunk holds');
  });
});
