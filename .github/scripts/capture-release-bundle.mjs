import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from './release-archive.mjs';

function packagesIn(chunk) {
  const dirs = new Set();
  for (const [id, metadata] of Object.entries(chunk.modules)) {
    if (metadata.renderedLength === 0) continue;
    const parts = id.replaceAll('\\', '/').split('/node_modules/');
    if (parts.length === 1) continue;
    const tail = parts.pop().split('/');
    dirs.add(
      [...parts, tail.slice(0, tail[0].startsWith('@') ? 2 : 1).join('/')].join('/node_modules/'),
    );
  }
  return [...dirs]
    .map((path) => {
      const { name, version } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
      assert(name && version, 'Unidentified bundled dependency');
      return [name, version];
    })
    .sort();
}

if (import.meta.main) {
  assert.equal(
    process.argv.length,
    3,
    'Usage: node .github/scripts/capture-release-bundle.mjs OUTPUT.json',
  );
  const output = resolve(process.argv[2]);
  const cli = resolve('packages/cli');
  process.chdir(cli);
  const { build } = await import(
    pathToFileURL(createRequire(join(cli, 'package.json')).resolve('tsdown')).href
  );
  const { default: configs } = await import(pathToFileURL(join(cli, 'tsdown.config.ts')).href);
  const { default: project } = await import(pathToFileURL(join(cli, 'tsdown.brain.ts')).href);
  const evidence = [];
  for (const config of [configs[0], project]) {
    await build({
      ...config,
      config: false,
      write: false,
      clean: false,
      logLevel: 'silent',
      hooks: {
        'build:done': ({ chunks }) => {
          for (const chunk of chunks) {
            if (chunk.type !== 'chunk') continue;
            const path = `${config.outDir ?? 'dist'}/${chunk.fileName}`;
            const bytes = Buffer.from(chunk.code);
            evidence.push({
              path,
              size: bytes.length,
              sha256: sha256(bytes),
              packages: packagesIn(chunk),
            });
          }
        },
      },
    });
  }
  writeFileSync(output, JSON.stringify(evidence), { flag: 'wx' });
}
