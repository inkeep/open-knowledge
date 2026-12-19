import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { canMakeLinks } from '../../../../../test-support/capabilities.test-helper.ts';

const toolchain = resolve(import.meta.dirname, '../../../../..', 'packages/slidev-toolchain');
const verifier = join(toolchain, 'runner', 'verify.mjs');
const esbuildPath = process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'ok-slidev-verifier-'));
  roots.push(directory);
  return directory;
}

function payloadRoot(root = temporaryDirectory()): string {
  for (const name of ['package.json', 'payload.mjs'])
    copyFileSync(join(toolchain, name), join(root, name));
  mkdirSync(join(root, 'node_modules'));
  for (const name of ['@slidev', 'floating-vue'])
    symlinkSync(
      join(toolchain, 'node_modules', name),
      join(root, 'node_modules', name),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  return root;
}

function linkOutside(target: string, link: string): void {
  if (process.platform === 'win32' && !canMakeLinks())
    symlinkSync(dirname(target), link, 'junction');
  else symlinkSync(target, link);
}

function stagedPayload() {
  const container = temporaryDirectory();
  const root = join(container, 'Users/user/.openknowledge/plugins/slidev/staging-1/tree');
  mkdirSync(root, { recursive: true });
  return { container, root: payloadRoot(root) };
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function addDependency(root: string, name: string, manifest: Record<string, unknown> = {}): string {
  const directory = join(root, 'node_modules', name);
  write(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  rootManifest.dependencies[name] = '1.0.0';
  writeFileSync(join(root, 'package.json'), JSON.stringify(rootManifest));
  return directory;
}

function verify(root: string, ...flags: string[]) {
  return runVerifier(verifier, root, ...flags);
}

function runVerifier(script: string, root: string, ...flags: string[]) {
  const result = spawnSync(process.execPath, [script, root, ...flags], {
    cwd: root,
    env: { HOME: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (result.error) throw result.error;
  return result;
}

test('accepts the workspace CLI through a linked pnpm store', { timeout: 120_000 }, () => {
  const workspace = temporaryDirectory();
  const runner = join(workspace, 'packages/slidev-toolchain/runner/verify.mjs');
  mkdirSync(dirname(runner), { recursive: true });
  copyFileSync(verifier, runner);
  mkdirSync(join(workspace, 'node_modules'));
  symlinkSync(
    resolve(toolchain, '../../node_modules/.pnpm'),
    join(workspace, 'node_modules/.pnpm'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const passed = runVerifier(runner, payloadRoot());
  expect(passed.status, passed.stderr).toBe(0);
});

test('refuses a required package available only in an ancestor install', {
  timeout: 120_000,
}, () => {
  const { container, root } = stagedPayload();
  const control = verify(root);
  expect(control.status, control.stderr).toBe(0);
  mkdirSync(join(container, 'node_modules'));
  renameSync(join(root, 'node_modules/floating-vue'), join(container, 'node_modules/floating-vue'));
  const refused = verify(root);
  expect(refused.status, refused.stderr).toBe(2);
  expect(refused.stderr).toContain('floating-vue');
});

test('treats optional supports-color in an ancestor as unavailable without loading it', {
  timeout: 120_000,
}, () => {
  const { container, root } = stagedPayload();
  const outside = join(container, 'node_modules/supports-color');
  const marker = join(root, 'supports-color.ran');
  write(join(outside, 'index.js'), "require('node:fs').writeFileSync('supports-color.ran', '');");
  appendFileSync(
    join(root, 'payload.mjs'),
    `import { createRequire } from 'node:module';
try {
  createRequire(import.meta.url)('supports-color');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
`,
  );
  const passed = verify(root);
  expect(passed.status, passed.stderr).toBe(0);
  expect(existsSync(marker)).toBe(false);

  renameSync(outside, join(root, 'node_modules/supports-color'));
  const control = verify(root);
  expect(control.status, control.stderr).toBe(0);
  expect(existsSync(marker)).toBe(true);
});

test('refuses an ancestor module imported by the payload', { timeout: 120_000 }, () => {
  const { container, root } = stagedPayload();
  write(join(container, 'node_modules/ok-helper/index.js'), '');
  appendFileSync(join(root, 'payload.mjs'), "import 'ok-helper';\n");
  const refused = verify(root);
  expect(refused.status, refused.stderr).toBe(2);
  expect(refused.stderr).toContain('ok-helper');
});

test.each(['ancestor', 'absent'])(
  'refuses a wrapped missing native binding error when the package is %s',
  { timeout: 120_000 },
  (placement) => {
    const { container, root } = stagedPayload();
    if (placement === 'ancestor')
      write(join(container, 'node_modules/@rolldown/binding-fake/index.js'), '');
    appendFileSync(
      join(root, 'payload.mjs'),
      `import { createRequire } from 'node:module';
try {
  createRequire(import.meta.url)('@rolldown/binding-fake');
} catch (error) {
  throw new Error('Cannot find native binding', { cause: new Error(error.message) });
}
`,
    );
    const refused = verify(root);
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain('Cannot find native binding');
  },
);

test('treats a missing package blocked by an ancestor export map as unavailable', {
  timeout: 120_000,
}, () => {
  const { container, root } = stagedPayload();
  const outside = join(container, 'node_modules/ok-unhead');
  write(
    join(outside, 'package.json'),
    JSON.stringify({ name: 'ok-unhead', version: '2.0.17', exports: { '.': './index.js' } }),
  );
  write(join(outside, 'index.js'), '');

  const optionalDir = join(container, 'Users/user/.openknowledge/plugins/slidev/opt');
  mkdirSync(optionalDir, { recursive: true });
  const optionalRoot = payloadRoot(optionalDir);
  appendFileSync(
    join(optionalRoot, 'payload.mjs'),
    `try {
  await import('ok-unhead/parser');
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
`,
  );
  const optionalResult = verify(optionalRoot);
  expect(optionalResult.status, optionalResult.stderr).toBe(0);

  appendFileSync(join(root, 'payload.mjs'), "import 'ok-unhead/parser';\n");
  const refused = verify(root);
  expect(refused.status, refused.stderr).toBe(2);
  expect(refused.stderr).toContain('ok-unhead/parser');
});

test.each([
  ['import', "import './required.cjs';"],
  [
    'require',
    "import { createRequire } from 'node:module'; createRequire(import.meta.url)('./required.cjs');",
  ],
])('refuses a missing required module loaded with %s', { timeout: 120_000 }, (_, statement) => {
  const root = payloadRoot();
  const required = join(root, 'required.cjs');
  write(required, '');
  appendFileSync(join(root, 'payload.mjs'), `${statement}\n`);
  const control = verify(root);
  expect(control.status, control.stderr).toBe(0);

  rmSync(required);
  const refused = verify(root);
  expect(refused.status, refused.stderr).toBe(2);
  expect(refused.stderr).toContain('required.cjs');
});

test('refuses a manifest linked outside the install root', { timeout: 120_000 }, () => {
  const root = payloadRoot();
  const manifest = join(root, 'package.json');
  const target = join(temporaryDirectory(), 'package.json');
  renameSync(manifest, target);
  linkOutside(target, manifest);
  const refused = verify(root);
  expect(refused.status, refused.stderr).toBe(2);
  expect(refused.stderr).toContain('package.json');
});

test.each(['elkjs@0.12.0', 'mermaid@12.0.0', 'flat-elk', 'flat-mermaid12'])(
  'the real toolchain verifier refuses an unsupported closure in a payload root: %s',
  {
    timeout: 120_000,
  },
  (unsupported) => {
    const root = payloadRoot();
    const store = join(root, 'node_modules', '.pnpm');
    mkdirSync(store);
    const control = verify(root);
    expect(control.status, control.stderr).toBe(0);
    if (unsupported === 'flat-elk') {
      rmSync(store, { recursive: true });
      mkdirSync(join(root, 'node_modules', 'elkjs'));
    } else if (unsupported === 'flat-mermaid12') {
      rmSync(store, { recursive: true });
      write(
        join(root, 'node_modules', 'mermaid', 'package.json'),
        JSON.stringify({ version: '12.0.0' }),
      );
    } else mkdirSync(join(store, unsupported));
    const refused = verify(root);
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toMatch(/unsupported ELK renderer/);
  },
);

describe('the --natives check', { timeout: 120_000 }, () => {
  test.each(['esbuild', 'addon.node'])(
    'ignores a missing optional package with %s in an ancestor install',
    (file) => {
      const { container, root } = stagedPayload();
      const name = process.platform === 'linux' ? '@esbuild/darwin-x64' : '@esbuild/linux-x64';
      addDependency(root, 'ok-optional', { optionalDependencies: { [name]: '1.0.0' } });
      const outside = join(container, 'node_modules', name);
      write(join(outside, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
      const executable = join(outside, esbuildPath);
      write(executable, '#!/bin/sh\n: > "$0.ran"\n');
      chmodSync(executable, 0o755);
      if (file === 'addon.node') write(join(outside, file), 'not a native module');

      const passed = verify(root, '--natives');
      expect(passed.status, passed.stderr).toBe(0);
      expect(existsSync(`${executable}.ran`)).toBe(false);
    },
  );

  test('loads the payload natives and runs its esbuild', () => {
    const passed = verify(payloadRoot(), '--natives');
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toMatch(/[1-9]\d* \.node files loaded, [1-9]\d* esbuild executables ran/);
  });

  test('refuses an installed host esbuild package with no executable', () => {
    const root = payloadRoot();
    const name = `@esbuild/${process.platform}-${process.arch}`;
    const dir = addDependency(root, name, {
      os: [process.platform],
      cpu: [process.arch],
    });
    mkdirSync(dirname(join(dir, esbuildPath)), { recursive: true });
    const refused = verify(root, '--natives');
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain(join(name, esbuildPath));
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses an installed host esbuild inside an inaccessible directory',
    () => {
      const root = payloadRoot();
      const name = `@esbuild/${process.platform}-${process.arch}`;
      const dir = addDependency(root, name, {
        os: [process.platform],
        cpu: [process.arch],
      });
      const stub = join(dir, esbuildPath);
      write(stub, '#!/bin/sh\necho 0.28.1\n');
      chmodSync(stub, 0o755);
      const binDir = dirname(stub);
      chmodSync(binDir, 0o000);
      try {
        const refused = verify(root, '--natives');
        expect(refused.status, refused.stderr).toBe(2);
        expect(refused.stderr).toContain('EACCES');
      } finally {
        chmodSync(binDir, 0o755);
      }
    },
  );

  test('ignores an esbuild name declared by an unrelated dependency', () => {
    const root = payloadRoot();
    addDependency(root, 'ok-other', { name: `@esbuild/${process.platform}-${process.arch}` });
    const passed = verify(root, '--natives');
    expect(passed.status, passed.stderr).toBe(0);
  });

  test.each(['addon.node', 'esbuild'])('refuses a link to %s outside the install root', (file) => {
    const root = payloadRoot();
    const name =
      file === 'addon.node' ? 'ok-addon' : `@esbuild/${process.platform}-${process.arch}`;
    const dir = addDependency(root, name);
    const link = join(dir, file === 'addon.node' ? file : esbuildPath);
    const target = join(temporaryDirectory(), file);
    write(target, 'not a native binary');
    mkdirSync(dirname(link), { recursive: true });
    linkOutside(target, link);
    const refused = verify(root, '--natives');
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain('outside the install root');
  });

  test('skips natives built for another platform', () => {
    const root = payloadRoot();
    const elsewhere = process.platform === 'linux' ? 'darwin' : 'linux';
    write(
      join(
        addDependency(root, 'ok-prebuilt-native'),
        'prebuilds',
        `addon.${elsewhere}-${process.arch}.node`,
      ),
      'not a native module',
    );
    write(
      join(addDependency(root, 'ok-foreign-native', { os: [elsewhere] }), 'addon.node'),
      'not a native module',
    );
    const passed = verify(root, '--natives');
    expect(passed.status, passed.stderr).toBe(0);
  });

  test('refuses a payload whose .node does not load', () => {
    const root = payloadRoot();
    write(join(addDependency(root, 'ok-damaged-native'), 'addon.node'), 'not a native module');
    const statically = verify(root);
    expect(statically.status, statically.stderr).toBe(0);
    const refused = verify(root, '--natives');
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toMatch(/ok-damaged-native[/\\]addon\.node cannot load/);
  });

  test(
    process.platform === 'win32'
      ? 'refuses a payload whose esbuild executable cannot start'
      : 'refuses a payload whose esbuild is killed by a signal',
    () => {
      const root = payloadRoot();
      const stub = join(
        addDependency(root, `@esbuild/${process.platform}-${process.arch}`, {
          os: [process.platform],
          cpu: [process.arch],
        }),
        esbuildPath,
      );
      write(
        stub,
        process.platform === 'win32' ? 'invalid executable' : '#!/bin/sh\nkill -KILL $$\n',
      );
      chmodSync(stub, 0o755);
      const refused = verify(root, '--natives');
      expect(refused.status, refused.stderr).toBe(2);
      expect(refused.stderr).toMatch(
        process.platform === 'win32' ? /esbuild .* cannot run:/ : /esbuild .* cannot run: SIGKILL/,
      );
    },
  );

  test('a payload entry that throws exits 1 as an uncaught error, not the refusal status', () => {
    const root = payloadRoot();
    writeFileSync(join(root, 'payload.mjs'), 'throw new Error("forced verifier crash");\n');
    const crashed = verify(root, '--natives');
    expect(crashed.status).toBe(1);
    expect(crashed.stderr).toContain('forced verifier crash');
  });
});

test('the verifier refuses missing, malformed or external icon data with an intact manifest', {
  timeout: 120_000,
}, () => {
  const container = mkdtempSync(join(tmpdir(), 'ok-slidev-icons-'));
  roots.push(container);
  const root = join(container, 'plugin');
  const modules = join(root, 'node_modules');
  const { packages } = JSON.parse(
    readFileSync(join(toolchain, 'plugin/package-lock.json'), 'utf8'),
  );
  write(join(root, 'package.json'), JSON.stringify(packages['']));
  for (const name of [
    '@slidev/cli',
    '@slidev/parser',
    '@slidev/client',
    '@slidev/theme-default',
    'floating-vue',
  ])
    write(join(modules, name, 'package.json'), JSON.stringify(packages[`node_modules/${name}`]));
  write(join(modules, 'floating-vue/dist/style.css'), '');
  write(
    join(modules, 'mermaid/package.json'),
    JSON.stringify({ ...packages['node_modules/mermaid'], main: 'dist/index.js' }),
  );
  write(join(modules, 'mermaid/dist/index.js'), '');
  write(
    join(root, 'payload.mjs'),
    `export function createDataUtils() {}
     export function createServer() {}
     export function resolveOptions() {}
     export const parser = { load() {}, resolveConfig() {} };`,
  );
  for (const name of ['carbon', 'ph', 'svg-spinners']) {
    const directory = join(modules, '@iconify-json', name);
    write(join(directory, 'package.json'), JSON.stringify({ name: `@iconify-json/${name}` }));
    write(join(directory, 'icons.json'), JSON.stringify({ prefix: name, icons: {} }));
  }
  const control = verify(root);
  expect(control.status, control.stderr).toBe(0);
  const icons = join(modules, '@iconify-json/svg-spinners/icons.json');
  rmSync(icons);
  const missing = verify(root);
  expect.soft(missing.status, missing.stderr).toBe(2);
  expect.soft(missing.stderr).toContain('ENOENT');
  write(icons, '{');
  const malformed = verify(root);
  expect.soft(malformed.status, malformed.stderr).toBe(2);
  expect.soft(malformed.stderr).toContain('invalid JSON');
  write(icons, '{"prefix":"svg-spinners","icons":null}');
  const invalidShape = verify(root);
  expect.soft(invalidShape.status, invalidShape.stderr).toBe(2);
  expect.soft(invalidShape.stderr).toContain('invalid icon map');
  const externalDir = join(container, 'external-icons');
  const external = join(externalDir, 'icons.json');
  write(external, '{"prefix":"svg-spinners","icons":{}}');
  if (process.platform === 'win32' && !canMakeLinks()) {
    const pkgDir = dirname(icons);
    rmSync(pkgDir, { recursive: true, force: true });
    symlinkSync(externalDir, pkgDir, 'junction');
  } else {
    rmSync(icons);
    symlinkSync(external, icons);
  }
  const linked = verify(root);
  expect(linked.status, linked.stderr).toBe(2);
  expect(linked.stderr).toContain('outside the install root');
});

test('a usage error exits 1', () => {
  const root = payloadRoot();
  for (const args of [[], ['--natives'], [root, root], [join(root, 'payload.mjs')]]) {
    const usage = spawnSync(process.execPath, [verifier, ...args], { encoding: 'utf8' });
    expect(usage.status, usage.stderr).toBe(1);
    expect(usage.stderr).toContain('Usage: node verify.mjs <payload-root> [--natives]');
  }
});
