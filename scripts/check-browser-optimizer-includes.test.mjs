import { rejects } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

function copyCli({ onTestFinished, signal }) {
  const root = mkdtempSync(join(tmpdir(), 'optimizer-check-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts/check-browser-optimizer-includes.mjs');
  copyFileSync(new URL('./check-browser-optimizer-includes.mjs', import.meta.url), script);
  const run = (...args) =>
    promisify(execFile)(process.execPath, [script, ...args], { cwd: root, env: {}, signal });
  return { root, run };
}

function rendererFixture(context) {
  const { root, run } = copyCli(context);
  const app = join(root, 'packages/app');
  mkdirSync(join(app, 'src'), { recursive: true });
  mkdirSync(join(app, 'tests/foundation'), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{}');
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'importers:\n  packages/app: {}\n');
  writeFileSync(join(app, 'src/view.ts'), "export * from 'views/panel';");
  symlinkSync(
    fileURLToPath(new URL('../test-support', import.meta.url)),
    join(root, 'test-support'),
    'junction',
  );
  return { app, run };
}

test('reports missing and stale lists with a working regeneration command', async (context) => {
  const { app, run } = rendererFixture(context);
  await run('--write');
  rmSync(join(app, 'tests/foundation/browser-renderer-includes.generated.ts'));
  await rejects(run(), (error) => {
    expect(error.code).toBe(1);
    expect(error.stderr).not.toContain('NOT-RUN:');
    expect(error.stderr).toContain('browser-renderer-includes.generated.ts');
    expect(error.stderr).toContain('node scripts/check-browser-optimizer-includes.mjs --write');
    return true;
  });
  await run('--write');
  await expect(run()).resolves.toMatchObject({ stdout: expect.stringContaining('IDs derived') });
  writeFileSync(join(app, 'src/view.ts'), "export * from 'views/menu';");
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('views/menu'),
  });
});

test('reports the location and diagnostic of an invalid renderer file', async (context) => {
  const { app, run } = rendererFixture(context);
  writeFileSync(join(app, 'src/view.ts'), "import 'views/menu';\nconst broken = ;");
  await rejects(run(), (error) => {
    expect(error.code).toBe(1);
    expect(error.stderr).toContain('view.ts:2:16: Expression expected.');
    expect(error.stderr).not.toContain('NOT-RUN:');
    return true;
  });
});

test('surfaces unexpected filesystem errors with their stack', async (context) => {
  const { app, run } = rendererFixture(context);
  rmSync(join(app, 'package.json'));
  await rejects(run(), (error) => {
    expect(error.code).toBe(1);
    expect(error.stderr).not.toContain('NOT-RUN:');
    expect(error.stderr).toMatch(/\n\s+at /);
    expect(error.stderr).toContain('package.json');
    expect(error.stderr).not.toContain('--write');
    return true;
  });
});

test('prints usage for an unrecognized argument', async (context) => {
  const { run } = copyCli(context);
  await rejects(run('--unknown'), (error) => {
    expect(error.code).toBe(2);
    expect(error.stderr).toMatch(/^Usage: .*check-browser-optimizer-includes\.mjs.*--write/m);
    expect(error.stderr).not.toContain('NOT-RUN:');
    return true;
  });
});

test('names a dependency the generator cannot load', async (context) => {
  const { root, run } = copyCli(context);
  mkdirSync(join(root, 'test-support'));
  copyFileSync(
    new URL('../test-support/browser-renderer-includes.ts', import.meta.url),
    join(root, 'test-support/browser-renderer-includes.ts'),
  );
  copyFileSync(
    new URL('../test-support/browser-renderer-source.ts', import.meta.url),
    join(root, 'test-support/browser-renderer-source.ts'),
  );
  for (const dir of ['node_modules', 'packages']) {
    symlinkSync(fileURLToPath(new URL(`../${dir}`, import.meta.url)), join(root, dir), 'junction');
  }
  await rejects(run(), (error) => {
    expect(error.code).toBe(2);
    expect(error.stderr).toMatch(/^NOT-RUN: .*test-only-source-file\.mjs/m);
    return true;
  });
});

test('checks the renderer inventory with a separate app-local lockfile', async (context) => {
  const { app, run } = rendererFixture(context);
  await run('--write');
  writeFileSync(join(app, 'pnpm-lock.yaml'), 'importers: { "packages/app": {} }');
  await expect(run()).resolves.toMatchObject({ stdout: expect.stringContaining('1 IDs derived') });
});
