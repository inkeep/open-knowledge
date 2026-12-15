import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

const toolchain = resolve(import.meta.dirname, '../../../../..', 'packages/slidev-toolchain');
const verifier = join(toolchain, 'runner', 'verify.mjs');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function payloadRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-slidev-verifier-'));
  roots.push(root);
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
  return spawnSync(process.execPath, [verifier, root, ...flags], {
    encoding: 'utf8',
    timeout: 45_000,
  });
}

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
  test('loads the payload natives and runs its esbuild', () => {
    const passed = verify(payloadRoot(), '--natives');
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toMatch(/[1-9]\d* \.node files loaded, [1-9]\d* esbuild executables ran/);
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

  test.skipIf(process.platform === 'win32')(
    'refuses a payload whose esbuild is killed by a signal',
    () => {
      const root = payloadRoot();
      const stub = join(
        addDependency(root, `@esbuild/${process.platform}-${process.arch}`, {
          os: [process.platform],
          cpu: [process.arch],
        }),
        'bin',
        'esbuild',
      );
      write(stub, '#!/bin/sh\nkill -KILL $$\n');
      chmodSync(stub, 0o755);
      const refused = verify(root, '--natives');
      expect(refused.status, refused.stderr).toBe(2);
      expect(refused.stderr).toMatch(/esbuild .* cannot run: SIGKILL/);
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

test('a usage error exits 1', () => {
  const root = payloadRoot();
  for (const args of [[], ['--natives'], [root, root], [join(root, 'payload.mjs')]]) {
    const usage = spawnSync(process.execPath, [verifier, ...args], { encoding: 'utf8' });
    expect(usage.status, usage.stderr).toBe(1);
    expect(usage.stderr).toContain('Usage: node verify.mjs <payload-root> [--natives]');
  }
});
