import { defaultClientConditions, defineConfig } from 'vite';
import svgr from 'vite-plugin-svgr';
import { RENDERER_DEDUPE } from '../vite.dedupe';
import { rendererTransforms } from '../vite.renderer-transforms';
import { APP_SVGR_OPTIONS } from '../vite.svgr';

export default defineConfig({
  plugins: [svgr(APP_SVGR_OPTIONS), ...rendererTransforms()],
  resolve: {
    tsconfigPaths: true,
    conditions: ['@inkeep/source', ...defaultClientConditions],
    dedupe: [...RENDERER_DEDUPE],
  },
  json: { namedExports: false },
});
