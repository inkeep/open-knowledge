export const ROUND_READS = {
  test: './live-quickstart-page.uncached.test.ts',
  reads:
    'the docs quickstart page it writes through the bridge, the server parse worker its test server starts by path with everything it imports, and the server package manifest the server source reads for its version',
  roots: ['packages/server/src/parse-worker.ts'],
  include: ['docs/content/get-started/quickstart.mdx', 'packages/server/package.json'],
};
