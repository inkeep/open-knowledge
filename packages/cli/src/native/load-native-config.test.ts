import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import {
  describeNativeFailure,
  MissingNativeBindingError,
  requireNativeConfigModule,
} from './load-native-config.ts';

function withCapturedStderr(fn: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  const priorEnv = process.env.OK_DEBUG_NATIVE;
  let captured = '';
  process.env.OK_DEBUG_NATIVE = '1';
  // biome-ignore lint/suspicious/noExplicitAny: minimal stderr.write spy for the test.
  process.stderr.write = ((chunk: any) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
    if (priorEnv === undefined) delete process.env.OK_DEBUG_NATIVE;
    else process.env.OK_DEBUG_NATIVE = priorEnv;
  }
  return captured;
}

const BROKEN_BINARY_URL = 'file:///app/dist/cli.mjs';

function moduleNotFound(id: string): never {
  throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
}

const BUNDLED_MODULE_URL = 'file:///app/dist/cli.mjs';
const SENTINEL_BUNDLED = { source: 'bundled' };
const SENTINEL_WORKSPACE = { source: 'workspace' };

function bundledLoaderPath(moduleUrl: string): string {
  return fileURLToPath(moduleUrl).replace(/cli\.mjs$/, 'native/index.js');
}

describe('requireNativeConfigModule resolution order', () => {
  test('loads the dist-relative bundle first when present', () => {
    const expectedBundlePath = bundledLoaderPath(BUNDLED_MODULE_URL);
    let workspaceTried = false;

    const mod = requireNativeConfigModule({
      moduleUrl: BUNDLED_MODULE_URL,
      requireModule: (id) => {
        if (id === expectedBundlePath) return SENTINEL_BUNDLED;
        workspaceTried = true;
        return SENTINEL_WORKSPACE;
      },
    });

    expect(mod).toBe(SENTINEL_BUNDLED);
    expect(workspaceTried).toBe(false);
  });

  test('falls back to the workspace package when no bundled binary exists', () => {
    const mod = requireNativeConfigModule({
      moduleUrl: BUNDLED_MODULE_URL,
      requireModule: (id) => {
        if (id === '@inkeep/openknowledge-native-config') return SENTINEL_WORKSPACE;
        throw new Error(`MODULE_NOT_FOUND: ${id}`);
      },
    });

    expect(mod).toBe(SENTINEL_WORKSPACE);
  });

  test('returns null when neither the bundle nor the workspace package resolves', () => {
    const mod = requireNativeConfigModule({
      moduleUrl: BUNDLED_MODULE_URL,
      requireModule: (id) => {
        throw new Error(`MODULE_NOT_FOUND: ${id}`);
      },
    });

    expect(mod).toBeNull();
  });

  test('computes the bundled path relative to the calling module dir', () => {
    const requested: string[] = [];

    requireNativeConfigModule({
      moduleUrl: 'file:///somewhere/else/dist/index.mjs',
      requireModule: (id) => {
        requested.push(id);
        if (id.endsWith('index.js')) return SENTINEL_BUNDLED;
        throw new Error(`MODULE_NOT_FOUND: ${id}`);
      },
    });

    expect(requested).toContain('/somewhere/else/dist/native/index.js');
  });

  test('a module in the brain command line folder loads the addon the package ships in dist', () => {
    const mod = requireNativeConfigModule({
      moduleUrl: 'file:///pkg/project/native-config-static.mjs',
      requireModule: (id) => {
        if (id === '/pkg/dist/native/index.js') return SENTINEL_BUNDLED;
        throw Object.assign(new Error(`Cannot find module '${id}'`), {
          code: 'MODULE_NOT_FOUND',
        });
      },
    });

    expect(mod).toBe(SENTINEL_BUNDLED);
  });
});

describe('broken-binary diagnostic (OK_DEBUG_NATIVE)', () => {
  test('surfaces a present-but-broken binary, distinct from the silent no-binary case', () => {
    const captured = withCapturedStderr(() => {
      const mod = requireNativeConfigModule({
        moduleUrl: BROKEN_BINARY_URL,
        requireModule: () => {
          throw new Error('dlopen failed: wrong ELF class');
        },
      });
      expect(mod).toBeNull();
    });
    expect(captured).toContain('native-config');
    expect(captured).toContain('dlopen failed');
  });

  test('stays silent for the no-binary case even under OK_DEBUG_NATIVE', () => {
    const captured = withCapturedStderr(() => {
      const mod = requireNativeConfigModule({
        moduleUrl: BROKEN_BINARY_URL,
        requireModule: (id) => moduleNotFound(id),
      });
      expect(mod).toBeNull();
    });
    expect(captured).toBe('');
  });
});

describe('describeNativeFailure', () => {
  test('renders the innermost cause first and drops the outermost past the bound', () => {
    let err = new Error('link-1');
    for (let i = 2; i <= 6; i++) err = Object.assign(new Error(`link-${i}`), { cause: err });
    const rendered = describeNativeFailure('load failed', err);
    expect(rendered).toBe('load failed: link-1 -> link-2 -> link-3 -> link-4 -> link-5');
    expect(rendered).not.toContain('link-6');
  });

  test('terminates on a cause chain that points back into itself', () => {
    const outer = new Error('outer');
    const inner = Object.assign(new Error('inner'), { cause: outer });
    outer.cause = inner;
    const rendered = describeNativeFailure('load failed', outer);
    expect(rendered).toBe('load failed: inner -> outer');
  });

  test('renders a non-Error without a chain', () => {
    expect(describeNativeFailure('load failed', null)).toBe('load failed: null');
    expect(describeNativeFailure('load failed', { code: 'EACCES' })).toBe(
      'load failed: object keys=[code]',
    );
  });
});

function loadBundle(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'ok-native-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const native = join(root, 'dist', 'native');
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, 'package.json'), '{"type":"commonjs"}');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(native, name), content);
  const moduleUrl = pathToFileURL(join(root, 'dist', 'cli.mjs')).href;
  const failures: unknown[] = [];
  const workspace = join(root, 'node_modules', '@inkeep', 'openknowledge-native-config');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'index.js'), 'module.exports = { source: "workspace" }');
  expect(requireNativeConfigModule({ moduleUrl }, (_, error) => failures.push(error))).toEqual(
    SENTINEL_WORKSPACE,
  );
  return failures;
}

const GNU_ONLY_LOADER = `const loadErrors = []
  try { require('./native-config.linux-x64-musl.node') } catch (e) { loadErrors.push(e) }
  try { require('@inkeep/openknowledge-native-config-linux-x64-musl') } catch (e) { loadErrors.push(e) }
  const error = new Error('Cannot find native binding.')
  error.cause = loadErrors.reduce((err, cur) => { cur.cause = err; return cur })
  throw error`;

test('a GNU-only bundle identifies the missing musl binding and how to recover', () => {
  const failures = loadBundle({
    'native-config.linux-x64-gnu.node': '',
    'index.js': GNU_ONLY_LOADER,
  });
  expect(failures).toHaveLength(1);
  const [failure] = failures;
  assert.instanceOf(failure, Error);
  expect(failure.message).toContain('native-config.linux-x64-musl.node');
  expect(failure.message).toContain('native-config.linux-x64-gnu.node');
  expect(failure.message).toMatch(/local.*build/i);
  expect(failure.message).toContain('@inkeep/openknowledge');
  expect(failure.message).toMatch(/reinstall/i);
  expect(failure.message).not.toMatch(/Require stack|\n/);
});

test('a corrupt binding retains the native load error even after a missing universal probe', () => {
  const failures = loadBundle({
    'native-config.darwin-arm64.node': 'corrupt',
    'index.js': `try { require('./native-config.darwin-universal.node') }
      catch (universal) {
        try { require('./native-config.darwin-arm64.node') }
        catch (error) { error.cause = universal; throw error }
      }`,
  });
  expect(failures).toMatchObject([{ code: 'ERR_DLOPEN_FAILED' }]);
});

test('a missing loader stays silent even with a bundled binary', () => {
  expect(loadBundle({ 'native-config.linux-x64-gnu.node': '' })).toEqual([]);
});

function failedLoads(folders: {
  bundle?: Record<string, string>;
  workspace: Record<string, string>;
}): unknown[] {
  const root = mkdtempSync(join(tmpdir(), 'ok-native-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const seeded: [string, Record<string, string> | undefined][] = [
    [join(root, 'dist', 'native'), folders.bundle],
    [join(root, 'node_modules', '@inkeep', 'openknowledge-native-config'), folders.workspace],
  ];
  for (const [dir, files] of seeded) {
    if (files === undefined) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  }
  const moduleUrl = pathToFileURL(join(root, 'dist', 'cli.mjs')).href;
  const failures: unknown[] = [];
  expect(requireNativeConfigModule({ moduleUrl }, (_, error) => failures.push(error))).toBeNull();
  return failures;
}

const GNU_ONLY_FOLDER = {
  'native-config.linux-x64-gnu.node': '',
  'index.js': GNU_ONLY_LOADER,
};

function expectMissingMuslBinding(failures: unknown[], count: number): void {
  expect(failures).toHaveLength(count);
  for (const failure of failures) {
    assert.instanceOf(failure, MissingNativeBindingError);
    expect(failure.message).toContain('native-config.linux-x64-musl.node');
    expect(failure.message).toContain('native-config.linux-x64-gnu.node');
  }
}

test('a checkout whose workspace loader also lacks the musl binding still names it', () => {
  expectMissingMuslBinding(failedLoads({ bundle: GNU_ONLY_FOLDER, workspace: GNU_ONLY_FOLDER }), 2);
});

test('without a bundled loader, a workspace loader missing the musl binding names it', () => {
  expectMissingMuslBinding(failedLoads({ workspace: GNU_ONLY_FOLDER }), 1);
});
