import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const builderYml = resolve(desktopRoot, 'electron-builder.yml');
const pkgJson = resolve(desktopRoot, 'package.json');
const afterPack = resolve(desktopRoot, 'scripts', 'afterPack.mjs');

function readBuilderConfig(): {
  asarUnpack?: string[];
  linux?: { files?: string[] };
  win?: { files?: string[]; signExts?: string[] };
  mac?: { target?: Array<{ target?: string; arch?: string[] }> };
} {
  return parse(readFileSync(builderYml, 'utf8'));
}

function readPkg(): {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
} {
  return JSON.parse(readFileSync(pkgJson, 'utf8'));
}

describe('node-pty desktop packaging config', () => {
  test('source files exist (premise check)', () => {
    expect(existsSync(builderYml)).toBe(true);
    expect(existsSync(pkgJson)).toBe(true);
    expect(existsSync(afterPack)).toBe(true);
  });

  test('node-pty is an upstream optionalDependency and @lydell/node-pty is not used', () => {
    const pkg = readPkg();
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.devDependencies };
    expect(
      pkg.optionalDependencies?.['node-pty'],
      'node-pty must be a pinned optionalDependency: electron-builder still packs installed ' +
        'optional production deps into the app, and optional placement keeps a failed node-gyp ' +
        'build from failing the whole workspace install.',
    ).toBe('1.2.0-beta.15');
    expect(
      pkg.dependencies?.['node-pty'],
      'node-pty must not also appear in dependencies — that placement makes its native build ' +
        'failure fatal to pnpm install on machines without a C toolchain.',
    ).toBeUndefined();
    expect(
      '@lydell/node-pty' in deps,
      '@lydell/node-pty recreates the keyring per-arch universal-merge hazard — use upstream node-pty.',
    ).toBe(false);
  });

  test('asarUnpack unpacks the node-pty prebuilds tree (covers extensionless spawn-helper)', () => {
    const patterns = readBuilderConfig().asarUnpack ?? [];
    expect(
      patterns.includes('**/node-pty/prebuilds/**'),
      "Add '**/node-pty/prebuilds/**' to electron-builder.yml asarUnpack. The generic '**/*.node' " +
        'rule does NOT cover node-pty/prebuilds/<arch>/spawn-helper (extensionless), and node-pty ' +
        'resolves that helper from app.asar.unpacked at runtime — packed-in-asar means ' +
        'pty.fork() fails with "posix_spawnp failed".',
    ).toBe(true);
  });

  test.each([
    ['linux-x64', 62],
    ['linux-arm64', 183],
  ])('%s ships an ELF pty.node for the declared architecture', (platformArch, elfMachine) => {
    const addon = resolve(
      desktopRoot,
      'node_modules',
      'node-pty',
      'prebuilds',
      platformArch,
      'pty.node',
    );
    expect(existsSync(addon), `node-pty must ship ${platformArch}/pty.node`).toBe(true);

    const binary = readFileSync(addon);
    expect([...binary.subarray(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
    expect(binary.readUInt16LE(18)).toBe(elfMachine);
  });

  test('linux packages node-pty but excludes foreign prebuilds and debug symbols', () => {
    const patterns = readBuilderConfig().linux?.files ?? [];
    expect(patterns).not.toContain('!**/node_modules/node-pty/**');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/**/*.pdb');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/darwin-*/**');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/win32-*/**');
    expect(patterns).toContain('!**/node_modules/node-pty/build/**');
    expect(patterns).toContain('!**/node_modules/@parcel/watcher/build/**');
  });

  test('win packages node-pty but excludes foreign prebuilds, debug symbols, and source trees', () => {
    const patterns = readBuilderConfig().win?.files ?? [];
    expect(
      patterns,
      'The blanket node-pty exclusion is gone for good: the Windows terminal runs on the ' +
        'win32 ConPTY prebuilds, so the win package must ship node-pty.',
    ).not.toContain('!**/node_modules/node-pty/**');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/**/*.pdb');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/darwin-*/**');
    expect(patterns).toContain('!**/node_modules/node-pty/prebuilds/linux-*/**');
    expect(
      patterns,
      "mac/win builds keep @electron/rebuild enabled and node-pty's node-gyp output under " +
        'build/ shadows the prebuilds at require() time — without this prune a cross-arch ' +
        'build ships builder-host binaries.',
    ).toContain('!**/node_modules/node-pty/build/**');
    expect(patterns).toContain('!**/node_modules/node-pty/third_party/**');
    const win32Excludes = patterns.filter(
      (pattern) => pattern.includes('node-pty') && pattern.includes('win32'),
    );
    expect(
      win32Excludes,
      'BOTH win32 arch prebuilds must ship in BOTH per-arch installers — the addon selects ' +
        'prebuilds/win32-<process.arch> at runtime, which keeps x64-under-emulation working ' +
        'on arm64 hosts.',
    ).toEqual([]);
  });

  test.each([
    ['win32-x64', 0x8664],
    ['win32-arm64', 0xaa64],
  ])(
    '%s ships PE conpty addons with the Microsoft ConPTY pair beside them',
    (platformArch, peMachine) => {
      for (const name of [
        'conpty.node',
        'conpty_console_list.node',
        'conpty/conpty.dll',
        'conpty/OpenConsole.exe',
      ]) {
        const file = resolve(
          desktopRoot,
          'node_modules',
          'node-pty',
          'prebuilds',
          platformArch,
          name,
        );
        expect(existsSync(file), `node-pty must ship ${platformArch}/${name}`).toBe(true);
        const binary = readFileSync(file);
        expect(binary.readUInt16LE(0), `${platformArch}/${name}: MZ magic`).toBe(0x5a4d);
        const peOffset = binary.readUInt32LE(0x3c);
        expect(binary.readUInt32LE(peOffset), `${platformArch}/${name}: PE signature`).toBe(0x4550);
        expect(binary.readUInt16LE(peOffset + 4), `${platformArch}/${name}: PE machine word`).toBe(
          peMachine,
        );
      }
    },
  );

  test('asarUnpack covers node-pty lib/ and package.json (conout worker runs off the real filesystem)', () => {
    const patterns = readBuilderConfig().asarUnpack ?? [];
    expect(
      patterns,
      "Add '**/node-pty/lib/**' to asarUnpack: node-pty reads ConPTY output on a worker thread " +
        '(lib/worker/conoutSocketWorker.js), and worker_threads cannot load JS from inside an asar.',
    ).toContain('**/node-pty/lib/**');
    expect(
      patterns,
      "Add '**/node-pty/package.json' to asarUnpack: the conout worker's CJS require() resolution " +
        "needs node-pty's package.json on the real filesystem beside the unpacked lib/.",
    ).toContain('**/node-pty/package.json');
  });

  test('win signing covers native addons and keeps the Microsoft-signed ConPTY pair (signExts intent)', () => {
    expect(
      readBuilderConfig().win?.signExts,
      'win.signExts must be [".node", "!OpenConsole.exe"]: electron-builder signs packaged .exe ' +
        'files by default, ".node" adds the native addons so Windows Application Control can load ' +
        "them, and re-signing OpenConsole.exe or conpty.dll would replace Microsoft's Authenticode " +
        "signature and split the ConPTY pair's provenance. electron-builder 26 checks every " +
        'positive entry before any "!" exclusion, so a ".dll" entry would re-sign conpty.dll. ' +
        'MIGRATION NOTE for the electron-builder v27 upgrade: v27 replaces ' +
        'win.signtoolOptions/azureSignOptions with a win.sign union — re-express this signing set ' +
        'under the new win.sign surface when bumping past ^26.',
    ).toEqual(['.node', '!OpenConsole.exe']);
  });

  test('afterPack makes the unpacked spawn-helper executable (unpack rule + chmod move together)', () => {
    const src = readFileSync(afterPack, 'utf8');
    expect(
      src.includes('ensureNodePtySpawnHelperExecutable'),
      'afterPack.mjs must call ensureNodePtySpawnHelperExecutable so the unpacked-but-0644 ' +
        'spawn-helper (node-pty#850) is chmod 0755 before signing. Unpacking it without chmod ' +
        'still ships a non-executable helper and the terminal dies at runtime.',
    ).toBe(true);
  });

  test('mac build stays arm64-only — no universal/x64 target (node-pty native would split the lipo merge)', () => {
    const targets = readBuilderConfig().mac?.target ?? [];
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) {
      const arches = t.arch ?? [];
      expect(
        arches,
        `mac.target "${t.target}" must ship arm64 only; got [${arches.join(', ')}]. A universal ` +
          'or x64 slice pulls node-pty (and keyring) per-arch natives into the @electron/universal ' +
          'merge, the hazard that forced this build arm64-only.',
      ).toEqual(['arm64']);
    }
  });
});

describe('node-pty electron-vite externalization', () => {
  test('node-pty is externalized in the main build despite optionalDependencies placement', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('OK_CLOUD_ORIGIN', 'https://build.example');
    const config: { main?: { build?: { rolldownOptions?: { external?: unknown } } } } = (
      await import('../../electron.vite.config.ts')
    ).default({ mode: 'production', command: 'build' });
    const external = config.main?.build?.rolldownOptions?.external;
    const externals = Array.isArray(external) ? external : [external];
    const pkg = readPkg();
    const autoExternalized = 'node-pty' in (pkg.dependencies ?? {});
    expect(
      autoExternalized || externals.includes('node-pty'),
      'node-pty must be externalized in the electron-vite main build. It lives in optionalDependencies, ' +
        "which externalizeDeps: true does NOT cover (it reads pkg.dependencies only) — add 'node-pty' to " +
        'main.build.rolldownOptions.external in electron.vite.config.ts, or the bundled loader breaks every ' +
        'packaged terminal spawn.',
    ).toBe(true);
  });
});
