export const ROUND_READS = {
  test: './vite-worker-decoder.uncached.test.ts',
  reads:
    "the app's renderer Vite config, which the web and the desktop both build, and everything it imports, the Lingui config the renderer transforms load by path, the guard script a renderer plugin reads by path, the core markdown entry the build resolves, the app and server package manifests it reads, and the lockfile that pins the decoder its worker build resolves",
  roots: ['packages/app/vite.*.ts', 'packages/app/lingui.config.ts'],
  include: [
    'packages/app/package.json',
    'packages/app/src/build/rejection-loop-guard-script.js',
    'packages/core/src/markdown/index.ts',
    'packages/server/package.json',
    'pnpm-lock.yaml',
  ],
};
