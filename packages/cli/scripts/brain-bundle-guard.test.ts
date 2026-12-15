import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'tsdown';
import { afterEach, expect, test } from 'vitest';
import config from '../tsdown.brain.ts';
import { assertLeanBrainModules } from './brain-bundle-guard.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('the actual bundled startup keeps native modules and deferred folder implementations out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  await build({ ...config, config: false, outDir: root, logLevel: 'silent' });
  const graph = JSON.parse(readFileSync(join(root, 'project-graph.json'), 'utf8'));
  expect(graph.eagerModules).toContain('src/brain-cli.ts');
  expect(graph.eagerModules).toContain('../core/src/brain-tool-schemas.ts');
  expect(graph.eagerModules.some((id: string) => id.endsWith('src/commands/skills.ts'))).toBe(
    false,
  );
  expect(graph.externals.every((id: string) => id.startsWith('node:'))).toBe(true);
  expect(
    graph.chunks.some((chunk: { dynamicImports: string[] }) => chunk.dynamicImports.length > 0),
  ).toBe(true);
});

test('an indirect generated-schema import of a server barrel fails the real bundle guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
  roots.push(root);
  writeFileSync(
    join(root, 'schema.ts'),
    `export * as server from ${JSON.stringify(resolve('../server/dist/index.mjs'))};`,
  );
  writeFileSync(
    join(root, 'entry.ts'),
    "import { server } from './schema.ts'; console.log(server);",
  );
  await expect(
    build({
      ...config,
      config: false,
      entry: { openknowledge: join(root, 'entry.ts') },
      outDir: join(root, 'out'),
      logLevel: 'silent',
    }),
  ).rejects.toThrow(/Forbidden eager project CLI dependencies/);
});

test.each(['source', 'emitted'] as const)(
  'an indirect schema import of the actual %s editor converter fails the real bundle guard',
  async (form) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-pkg-'));
    roots.push(root);
    let converter = resolve('../core/src/markdown/html-to-mdast.ts');
    if (form === 'emitted') {
      const outDir = join(root, 'packages/core/dist');
      await build({
        ...config,
        config: false,
        plugins: [],
        entry: { 'markdown/html-to-mdast': converter },
        outDir,
        logLevel: 'silent',
      });
      converter = join(outDir, 'markdown/html-to-mdast.mjs');
    }
    writeFileSync(
      join(root, 'schema.ts'),
      `export { htmlToMdast } from ${JSON.stringify(converter)};`,
    );
    writeFileSync(
      join(root, 'entry.ts'),
      "import { htmlToMdast } from './schema.ts'; console.log(htmlToMdast(process.argv[2]));",
    );
    await expect(
      build({
        ...config,
        config: false,
        entry: { openknowledge: join(root, 'entry.ts') },
        outDir: join(root, 'out'),
        logLevel: 'silent',
      }),
    ).rejects.toThrow(/Forbidden eager project CLI dependencies:\n[^\n]*html-to-mdast\.[cm]?[jt]s/);
  },
);

test.each([
  'packages/server/src/brain-runtime.ts',
  'packages/server/src/mcp/brain/handler.ts',
  'packages/server/dist/brain-runtime.mjs',
  'packages/server/dist/storage-runtime.mjs',
  'packages/server/dist/brain-mcp.mjs',
])('an eager %s in the project CLI graph fails the bundle guard', (id) => {
  expect(() => assertLeanBrainModules([`/repo/public/openknowledge/${id}`])).toThrow(
    `Forbidden eager project CLI dependencies:\n/repo/public/openknowledge/${id}`,
  );
});

test.each([
  'packages/server/dist/brain-mcp-catalog.mjs',
  'packages/server/dist/brain-mcp-request-body.mjs',
  'packages/server/dist/brain-mcp-transport-error.mjs',
  'packages/server/dist/brain-tool-definitions.mjs',
])('the lightweight %s entry stays allowed in the project CLI graph', (id) => {
  expect(() => assertLeanBrainModules([`/repo/public/openknowledge/${id}`])).not.toThrow();
});
