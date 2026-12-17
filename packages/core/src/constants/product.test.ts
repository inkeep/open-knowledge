import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openKnowledgeUserHomeDir } from './openknowledge-user-home.ts';
import {
  CLOUD_DESKTOP,
  currentCliCommandName,
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  DEV_FALLBACK_CLI_REFUSAL,
  defaultToDevChannel,
  desktopChannelLabel,
  desktopProductForCliCommand,
  envWithoutDevChannel,
  isDevChannel,
  OK_CHANNEL_ENV,
  OkCliCommand,
  PACKAGED_DESKTOP_PRODUCT_NAMES,
  resolveDesktopProductName,
  userHomeDisplayPath,
} from './product.ts';

describe('resolveDesktopProductName', () => {
  it.each([
    ['/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', 'stable'],
    ['/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta', 'beta'],
    [
      '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Server.app/Contents/MacOS/OpenKnowledge Beta Helper',
      'beta',
    ],
    [
      '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Server.app/Contents/MacOS/OpenKnowledge Helper',
      'stable',
    ],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Beta\\OpenKnowledge Beta.exe', 'beta'],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'beta'],
    ['/opt/OpenKnowledge/openknowledge', 'stable'],
    ['/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud', 'cloud'],
    [
      '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Helper.app/Contents/MacOS/OpenKnowledge Cloud Helper',
      'cloud',
    ],
    ['/opt/OpenKnowledge Cloud/openknowledge-cloud', 'cloud'],
    ['/usr/local/bin/node', 'stable'],
    ['/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', 'stable'],
  ] as const)('%s resolves to %s', (execPath, expected) => {
    expect(resolveDesktopProductName({}, execPath)).toBe(expected);
  });

  it.each([
    ['/usr/local/bin/node', 'Beta', 'beta'],
    ['C:\\Program Files\\nodejs\\node.exe', 'cloud', 'cloud'],
    ['/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', 'beta', 'beta'],
    [
      '/repo/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer)',
      'cloud',
      'cloud',
    ],
    ['/repo/node_modules/electron/dist/electron', 'dev', 'dev'],
  ] as const)(
    'lets OPENKNOWLEDGE_CHANNEL choose for the unpackaged %s (%s)',
    (execPath, channel, expected) => {
      expect(resolveDesktopProductName({ OPENKNOWLEDGE_CHANNEL: channel }, execPath)).toBe(
        expected,
      );
    },
  );

  it.each([
    ['/opt/OpenKnowledge-OSS/openknowledge-oss', 'beta', 'oss'],
    ['C:\\Programs\\OpenKnowledge-OSS.exe', 'cloud', 'oss'],
    ['/Applications/OpenKnowledge-OSS.app/Contents/MacOS/OpenKnowledge-OSS', 'stable', 'oss'],
    [
      '/Applications/OpenKnowledge-OSS.app/Contents/Library/LoginItems/OpenKnowledge-OSS Menu.app/Contents/MacOS/OpenKnowledge-OSS',
      'stable',
      'oss',
    ],
    ['OpenKnowledge-OSS Helper', 'dev', 'oss'],
    ['OpenKnowledge-OSS Menu', 'dev', 'oss'],
    ['OpenKnowledge-OSS Launcher', 'dev', 'oss'],
    ['/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', 'beta', 'stable'],
    [
      '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Helper.app/Contents/MacOS/OpenKnowledge Helper',
      'cloud',
      'stable',
    ],
    [
      '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Helper (Renderer).app/Contents/MacOS/OpenKnowledge Helper (Renderer)',
      'beta',
      'stable',
    ],
    ['/opt/OpenKnowledge/openknowledge', 'cloud', 'stable'],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe', 'beta', 'stable'],
    ['/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta', 'stable', 'beta'],
    [
      '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Helper.app/Contents/MacOS/OpenKnowledge Beta Helper',
      'stable',
      'beta',
    ],
    [
      '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Helper (Renderer).app/Contents/MacOS/OpenKnowledge Beta Helper (Renderer)',
      'cloud',
      'beta',
    ],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'stable', 'beta'],
    [
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Beta\\OpenKnowledge Beta.exe',
      'dev',
      'beta',
    ],
    ['/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud', 'stable', 'cloud'],
    [
      '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Helper.app/Contents/MacOS/OpenKnowledge Cloud Helper',
      'beta',
      'cloud',
    ],
    [
      '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Helper (Renderer).app/Contents/MacOS/OpenKnowledge Cloud Helper (Renderer)',
      'stable',
      'cloud',
    ],
    ['/opt/OpenKnowledge Cloud/openknowledge-cloud', 'beta', 'cloud'],
    [
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe',
      'stable',
      'cloud',
    ],
  ] as const)(
    'keeps the app product for %s even when OPENKNOWLEDGE_CHANNEL=%s',
    (execPath, channel, expected) => {
      expect(resolveDesktopProductName({ OPENKNOWLEDGE_CHANNEL: channel }, execPath)).toBe(
        expected,
      );
    },
  );

  it('ignores an unknown OPENKNOWLEDGE_CHANNEL inside an app executable', () => {
    expect(
      resolveDesktopProductName(
        { OPENKNOWLEDGE_CHANNEL: 'nightly' },
        '/opt/OpenKnowledge Beta/openknowledge-beta',
      ),
    ).toBe('beta');
  });

  it('rejects an unknown OPENKNOWLEDGE_CHANNEL outside an app instead of guessing', () => {
    expect(() => resolveDesktopProductName({ OPENKNOWLEDGE_CHANNEL: 'nightly' }, '')).toThrow(
      /OPENKNOWLEDGE_CHANNEL/,
    );
    expect(() =>
      resolveDesktopProductName({ OPENKNOWLEDGE_CHANNEL: 'nightly' }, '/usr/local/bin/node'),
    ).toThrow(/OPENKNOWLEDGE_CHANNEL/);
  });

  it('gives every channel a distinct MCP server name and chain tag', () => {
    const products = Object.values(DESKTOP_PRODUCTS);
    expect(new Set(products.map((p) => p.mcpServerName)).size).toBe(products.length);
    expect(new Set(products.map((p) => p.mcpChainTag)).size).toBe(products.length);
  });

  it('gives every channel a distinct user home and keychain service, keeping Stable on the config dir', () => {
    const products = Object.values(DESKTOP_PRODUCTS);
    expect(new Set(products.map((p) => p.userHomeDirName)).size).toBe(products.length);
    expect(new Set(products.map((p) => p.keyringService)).size).toBe(products.length);
    expect(DESKTOP_PRODUCTS.stable.userHomeDirName).toBe('.openknowledge');
    expect(DESKTOP_PRODUCTS.stable.keyringService).toBe('open-knowledge');
    expect(DESKTOP_PRODUCTS.beta.userHomeDirName).toBe('.openknowledge-beta');
    expect(DESKTOP_PRODUCTS.beta.keyringService).toBe('open-knowledge-beta');
    expect(DESKTOP_PRODUCTS.cloud.userHomeDirName).toBe('.openknowledge-cloud');
    expect(DESKTOP_PRODUCTS.cloud.keyringService).toBe('open-knowledge-cloud');
  });

  it('remembers the hyphenated home each channel used before the rename', () => {
    expect(
      Object.fromEntries(
        Object.entries(DESKTOP_PRODUCTS).map(([name, p]) => [name, p.retiredUserHomeDirNames]),
      ),
    ).toEqual({
      stable: ['.open-knowledge'],
      beta: ['.open-knowledge-beta'],
      cloud: ['.open-knowledge-cloud'],
      dev: ['.open-knowledge-dev'],
      oss: [],
    });
  });

  it('names every keychain service after its channel, and keeps the hyphenated host sign-in names for cleanup only', () => {
    expect(
      Object.fromEntries(
        Object.entries(DESKTOP_PRODUCTS).map(([name, p]) => [
          name,
          {
            cli: p.keyringService,
            retiredCli: p.retiredKeyringServices,
            signIn: p.signInKeyringService,
            retiredSignIn: p.retiredSignInKeyringServices,
            hostSignIn: p.hostSignInKeyringService,
          },
        ]),
      ),
    ).toEqual({
      stable: {
        cli: 'open-knowledge',
        retiredCli: [],
        signIn: 'open-knowledge-signin',
        retiredSignIn: ['open-knowledge-host'],
        hostSignIn: 'openknowledge-host',
      },
      beta: {
        cli: 'open-knowledge-beta',
        retiredCli: [],
        signIn: 'open-knowledge-beta-signin',
        retiredSignIn: ['open-knowledge-beta-host'],
        hostSignIn: 'openknowledge-beta-host',
      },
      cloud: {
        cli: 'open-knowledge-cloud',
        retiredCli: ['open-knowledge-cloud-cli'],
        signIn: 'open-knowledge-cloud-signin',
        retiredSignIn: ['open-knowledge-cloud-app', 'open-knowledge-cloud-host'],
        hostSignIn: 'openknowledge-cloud-host',
      },
      oss: {
        cli: 'openknowledge-oss',
        retiredCli: [],
        signIn: 'openknowledge-oss-signin',
        retiredSignIn: [],
        hostSignIn: 'openknowledge-oss-host',
      },
      dev: {
        cli: 'open-knowledge-dev',
        retiredCli: [],
        signIn: 'open-knowledge-dev-signin',
        retiredSignIn: ['open-knowledge-dev-host'],
        hostSignIn: 'openknowledge-dev-host',
      },
    });
    for (const product of Object.values(DESKTOP_PRODUCTS)) {
      expect(product.signInKeyringService).toBe(`${product.keyringService}-signin`);
      expect(product.hostSignInKeyringService).toBe(
        `${product.keyringService.replace('open-knowledge', 'openknowledge')}-host`,
      );
      if (product !== DESKTOP_PRODUCTS.oss)
        expect(product.retiredSignInKeyringServices).toContain(`${product.keyringService}-host`);
    }
  });

  it('keeps the CLI token store, the sign-in store and the host sign-in store on disjoint keychain services', () => {
    const products = Object.values(DESKTOP_PRODUCTS);
    const cliServices = products.flatMap((p) => [p.keyringService, ...p.retiredKeyringServices]);
    const signInServices = products.flatMap((p) => [
      p.signInKeyringService,
      ...p.retiredSignInKeyringServices,
      p.hostSignInKeyringService,
    ]);
    expect(cliServices.filter((service) => signInServices.includes(service))).toEqual([]);
    const all = [...cliServices, ...signInServices];
    expect(new Set(all).size).toBe(all.length);
  });

  it('names each channel’s deb and rpm after its Linux executable', () => {
    expect(
      Object.fromEntries(
        Object.entries(DESKTOP_PRODUCTS).map(([name, p]) => [name, p.linuxPackageNames]),
      ),
    ).toEqual({
      stable: { deb: 'openknowledge', rpm: 'openknowledge' },
      beta: { deb: 'openknowledge-beta', rpm: 'openknowledge-beta' },
      cloud: { deb: 'openknowledge-cloud', rpm: 'openknowledge-cloud' },
      dev: { deb: 'openknowledge-dev', rpm: 'openknowledge-dev' },
      oss: { deb: 'openknowledge-oss', rpm: 'openknowledge-oss' },
    });
    for (const product of Object.values(DESKTOP_PRODUCTS)) {
      expect(product.linuxPackageNames.deb).toBe(product.linuxExecutableName);
      expect(product.linuxPackageNames.rpm).toBe(product.linuxExecutableName);
    }
  });

  it('retires the package names each channel shipped before, and only its own', () => {
    expect(DESKTOP_PRODUCTS.stable.retiredLinuxPackageNames).toEqual({
      deb: [],
      rpm: ['OpenKnowledge'],
    });
    expect(DESKTOP_PRODUCTS.beta.retiredLinuxPackageNames).toEqual({
      deb: ['openknowledge-beta-desktop'],
      rpm: ['openknowledge-beta-desktop'],
    });
    expect(DESKTOP_PRODUCTS.cloud.retiredLinuxPackageNames).toEqual({
      deb: ['openknowledge-cloud-desktop'],
      rpm: ['openknowledge-cloud-desktop'],
    });
    const current = Object.values(DESKTOP_PRODUCTS).flatMap((p) => [
      p.linuxPackageNames.deb,
      p.linuxPackageNames.rpm,
    ]);
    const retired = Object.values(DESKTOP_PRODUCTS).flatMap((p) => [
      ...p.retiredLinuxPackageNames.deb,
      ...p.retiredLinuxPackageNames.rpm,
    ]);
    for (const name of retired) expect(current).not.toContain(name);
    for (const product of Object.values(DESKTOP_PRODUCTS)) {
      for (const name of product.retiredLinuxPackageNames.deb)
        expect(name).toMatch(/^[a-z0-9.+-]+$/);
    }
  });

  it('gives every channel its own deep-link scheme, keeping Stable on openknowledge', () => {
    expect(
      Object.fromEntries(
        Object.entries(DESKTOP_PRODUCTS).map(([name, p]) => [name, p.protocolScheme]),
      ),
    ).toEqual({
      stable: 'openknowledge',
      beta: 'openknowledge-beta',
      cloud: 'openknowledge-cloud',
      dev: 'openknowledge-dev',
      oss: 'openknowledge-oss',
    });
    expect(CLOUD_DESKTOP.protocolScheme).toBe(DESKTOP_PRODUCTS.cloud.protocolScheme);
  });

  it('gives the dev channel its own home, keychain, MCP key and lock channel', () => {
    const dev = resolveDesktopProductName({ OPENKNOWLEDGE_CHANNEL: 'dev' }, '/usr/local/bin/node');
    expect(dev).toBe('dev');
    expect(DESKTOP_PRODUCTS[dev]).toMatchObject({
      userHomeDirName: '.openknowledge-dev',
      keyringService: 'open-knowledge-dev',
      mcpServerName: 'openknowledge-dev',
      protocolScheme: 'openknowledge-dev',
    });
  });

  it('never resolves an executable to dev, which ships no app', () => {
    const dev = DESKTOP_PRODUCTS.dev;
    for (const execPath of [
      `/Applications/${dev.productName}.app/Contents/MacOS/${dev.productName}`,
      `/opt/${dev.productName}/${dev.linuxExecutableName}`,
      `C:\\Programs\\${dev.productName}\\${dev.productName}.exe`,
    ]) {
      expect(resolveDesktopProductName({}, execPath)).toBe('stable');
    }
    expect(PACKAGED_DESKTOP_PRODUCT_NAMES).toEqual(['stable', 'beta', 'cloud']);
  });
});

describe('a CLI launched from one app inside another app terminal', () => {
  const realExecPath = process.execPath;

  afterEach(() => {
    process.execPath = realExecPath;
    vi.unstubAllEnvs();
  });

  it('stays the Beta app when Stable passed OPENKNOWLEDGE_CHANNEL=stable down to it', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'stable');
    process.execPath =
      '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Server.app/Contents/MacOS/OpenKnowledge Beta Helper';

    expect(currentDesktopProduct().cliCommandName).toBe('openknowledge-beta');
    expect(openKnowledgeUserHomeDir('/Users/someone')).toBe(
      join('/Users/someone', '.openknowledge-beta'),
    );
  });
});

describe('defaultToDevChannel', () => {
  it('selects dev when no channel is set', () => {
    const env: Record<string, string | undefined> = {};
    defaultToDevChannel(env);
    expect(env.OPENKNOWLEDGE_CHANNEL).toBe('dev');
    expect(isDevChannel(env)).toBe(true);
    expect(resolveDesktopProductName(env, '/usr/local/bin/node')).toBe('dev');
  });

  it.each(['stable', 'beta', 'Beta'])('keeps an explicit OPENKNOWLEDGE_CHANNEL=%s', (channel) => {
    const env: Record<string, string | undefined> = { OPENKNOWLEDGE_CHANNEL: channel };
    defaultToDevChannel(env);
    expect(env.OPENKNOWLEDGE_CHANNEL).toBe(channel);
    expect(isDevChannel(env)).toBe(false);
  });

  it('treats a blank OPENKNOWLEDGE_CHANNEL as unset', () => {
    const env: Record<string, string | undefined> = { OPENKNOWLEDGE_CHANNEL: '  ' };
    defaultToDevChannel(env);
    expect(env.OPENKNOWLEDGE_CHANNEL).toBe('dev');
  });
});

describe('isDevChannel', () => {
  it.each([
    '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
    '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Server.app/Contents/MacOS/OpenKnowledge Beta Helper',
    '/opt/OpenKnowledge Cloud/openknowledge-cloud',
  ])(
    'agrees with the resolver that %s is its app, not dev, under OPENKNOWLEDGE_CHANNEL=dev',
    (execPath) => {
      const env = { OPENKNOWLEDGE_CHANNEL: 'dev' };
      expect(resolveDesktopProductName(env, execPath)).not.toBe('dev');
      expect(isDevChannel(env, execPath)).toBe(false);
    },
  );

  it('stays dev under OPENKNOWLEDGE_CHANNEL=dev outside an app', () => {
    const env = { OPENKNOWLEDGE_CHANNEL: 'dev' };
    expect(isDevChannel(env, '/usr/local/bin/node')).toBe(true);
    expect(resolveDesktopProductName(env, '/usr/local/bin/node')).toBe('dev');
  });
});

describe('desktopChannelLabel', () => {
  it.each([
    ['stable', 'OpenKnowledge (Stable)'],
    ['beta', 'OpenKnowledge Beta'],
    ['cloud', 'OpenKnowledge Cloud'],
    ['dev', 'OpenKnowledge Dev'],
  ])('%s is named %s', (channel, expected) => {
    expect(desktopChannelLabel(channel)).toBe(expected);
  });
});

describe('channel CLI command name', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('names openknowledge on Stable', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(currentCliCommandName()).toBe('openknowledge');
  });

  it('names openknowledge-beta on Beta', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(currentCliCommandName()).toBe('openknowledge-beta');
  });

  it('names openknowledge-cloud on Cloud', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    expect(currentCliCommandName()).toBe('openknowledge-cloud');
  });

  it('names openknowledge-dev on the dev channel, a bare command name like every other channel', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    expect(currentCliCommandName()).toBe('openknowledge-dev');
    expect(desktopProductForCliCommand('openknowledge-dev')).toBe(DESKTOP_PRODUCTS.dev);
  });

  it('maps a command name back to its product, and anything else to Stable', () => {
    expect(desktopProductForCliCommand('openknowledge-beta')).toBe(DESKTOP_PRODUCTS.beta);
    expect(desktopProductForCliCommand('openknowledge-cloud')).toBe(DESKTOP_PRODUCTS.cloud);
    expect(desktopProductForCliCommand('openknowledge')).toBe(DESKTOP_PRODUCTS.stable);
    expect(desktopProductForCliCommand(null)).toBe(DESKTOP_PRODUCTS.stable);
    expect(desktopProductForCliCommand('ok-beta')).toBe(DESKTOP_PRODUCTS.stable);
  });

  it('names each product home folder for display', () => {
    expect(userHomeDisplayPath(DESKTOP_PRODUCTS.stable, 'secrets.yml')).toBe(
      '~/.openknowledge/secrets.yml',
    );
    expect(userHomeDisplayPath(DESKTOP_PRODUCTS.beta, 'secrets.yml')).toBe(
      '~/.openknowledge-beta/secrets.yml',
    );
  });
});

describe('envWithoutDevChannel', () => {
  it('drops the dev channel and keeps everything else', () => {
    expect(
      envWithoutDevChannel({ PATH: '/usr/bin', OPENKNOWLEDGE_CHANNEL: 'dev', EMPTY: undefined }),
    ).toEqual({
      PATH: '/usr/bin',
    });
  });

  it('drops the dev channel under any key casing, as a Windows environment can carry it', () => {
    expect(envWithoutDevChannel({ Path: 'C:\\Windows', openknowledge_channel: ' Dev ' })).toEqual({
      Path: 'C:\\Windows',
    });
  });

  it('keeps a shipped channel, which every released CLI knows', () => {
    expect(envWithoutDevChannel({ OPENKNOWLEDGE_CHANNEL: 'beta' })).toEqual({
      OPENKNOWLEDGE_CHANNEL: 'beta',
    });
  });
});

describe('OkCliCommand', () => {
  const checkoutCli = ['node', '/src/cli.mjs'];

  it('pins dev only on a CLI the host supplies', () => {
    const cli = OkCliCommand.resolve({
      host: { cliArgs: checkoutCli },
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(cli.runnerInvocation(['start'])).toEqual({
      cliArgs: [...checkoutCli, 'start'],
      cliEnv: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(cli.refusalFor(['start'])).toBeUndefined();
  });

  it('never hands dev to the CLI on PATH, which a released build may be', () => {
    const cli = OkCliCommand.resolve({ env: { OPENKNOWLEDGE_CHANNEL: 'dev' } });
    expect(cli.runnerInvocation(['status'])).toEqual({
      cliArgs: ['openknowledge', 'status'],
      cliEnv: {},
    });
    expect(cli.spawn(['status'], { PATH: '/usr/bin', OPENKNOWLEDGE_CHANNEL: 'dev' })).toEqual({
      command: 'openknowledge',
      args: ['status'],
      env: { PATH: '/usr/bin' },
    });
  });

  it.each([[['start']], [['start', '--port', '0']]])(
    'refuses %j on every path when a dev build falls back to the CLI on PATH',
    (args) => {
      const cli = OkCliCommand.resolve({ env: { OPENKNOWLEDGE_CHANNEL: 'dev' } });
      expect(cli.refusalFor(args)).toBe(DEV_FALLBACK_CLI_REFUSAL);
      expect(cli.runnerInvocation(args)).toEqual({ refused: DEV_FALLBACK_CLI_REFUSAL });
      expect(cli.spawn(args, {})).toEqual({ refused: DEV_FALLBACK_CLI_REFUSAL });
      expect(() => cli.stdioServer(args)).toThrow(DEV_FALLBACK_CLI_REFUSAL);
      expect(() => cli.shellCommand(args, (part) => part)).toThrow(DEV_FALLBACK_CLI_REFUSAL);
    },
  );

  it('tells the developer to build and restart, since the CLI is resolved once per launch', () => {
    expect(DEV_FALLBACK_CLI_REFUSAL).toContain('pnpm build');
    expect(DEV_FALLBACK_CLI_REFUSAL).toContain('restart this dev build');
    expect(DEV_FALLBACK_CLI_REFUSAL).not.toMatch(/retry/i);
  });

  it('lets a fallback dev build read through the CLI on PATH', () => {
    const cli = OkCliCommand.resolve({ env: { OPENKNOWLEDGE_CHANNEL: 'dev' } });
    expect(cli.refusalFor(['status'])).toBeUndefined();
    expect(cli.refusalFor(['share', 'owners', '--json'])).toBeUndefined();
  });

  it('pins a shipped non-Stable channel on any CLI', () => {
    expect(
      OkCliCommand.resolve({
        host: { cliArgs: [] },
        env: { OPENKNOWLEDGE_CHANNEL: 'beta' },
      }).runnerInvocation([]),
    ).toEqual({
      cliArgs: ['openknowledge'],
      cliEnv: { OPENKNOWLEDGE_CHANNEL: 'beta' },
    });
  });

  it('pins nothing on Stable and refuses nothing', () => {
    const cli = OkCliCommand.resolve({
      host: { cliArgs: ['ok'] },
      env: { OPENKNOWLEDGE_CHANNEL: 'stable' },
    });
    expect(cli.runnerInvocation(['start'])).toEqual({ cliArgs: ['ok', 'start'], cliEnv: {} });
    expect(cli.refusalFor(['start'])).toBeUndefined();
  });

  it('carries the channel with the argv into every form a caller can take', () => {
    const cli = OkCliCommand.resolve({
      host: { cliArgs: checkoutCli },
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(cli.spawn(['mcp'], { OPENKNOWLEDGE_CHANNEL: 'dev', HOME: '/h' })).toEqual({
      command: 'node',
      args: ['/src/cli.mjs', 'mcp'],
      env: { HOME: '/h', OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(cli.stdioServer(['mcp'])).toEqual({
      command: 'node',
      args: ['/src/cli.mjs', 'mcp'],
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
    });
    expect(cli.shellCommand(['status'], (part) => part)).toBe(
      'OPENKNOWLEDGE_CHANNEL=dev node /src/cli.mjs status',
    );
  });

  it('applies a host overlay, where undefined removes an inherited key', () => {
    const cli = OkCliCommand.resolve({
      host: {
        cliArgs: ['/app/OpenKnowledge.exe', 'cli.mjs'],
        cliEnv: { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: undefined },
      },
      env: { OPENKNOWLEDGE_CHANNEL: 'stable' },
    });
    const spawn = cli.spawn([], { NODE_OPTIONS: '--inspect', PATH: 'C:\\Windows' });
    expect('env' in spawn && spawn.env).toEqual({
      PATH: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
    });
  });
});

it('requires a bundled CLI for every OSS invocation, including stdio and shell launch', () => {
  const env = { OPENKNOWLEDGE_CHANNEL: 'oss' };
  const missing = OkCliCommand.resolve({ env });
  for (const args of [['mcp'], ['start'], ['exec']]) {
    expect(missing.runnerInvocation(args)).toEqual({
      refused: expect.stringContaining('OpenKnowledge-OSS'),
    });
    expect(missing.spawn(args, {})).toHaveProperty('refused');
    expect(() => missing.stdioServer(args)).toThrow('OpenKnowledge-OSS');
    expect(() => missing.shellCommand(args, String)).toThrow('OpenKnowledge-OSS');
  }
  const pinned = OkCliCommand.resolve({
    env,
    host: { cliArgs: ['/opt/OpenKnowledge-OSS/openknowledge-oss', 'cli.mjs'] },
  });
  expect(pinned.spawn(['mcp'], { OPENKNOWLEDGE_CHANNEL: 'stable' })).toEqual({
    command: '/opt/OpenKnowledge-OSS/openknowledge-oss',
    args: ['cli.mjs', 'mcp'],
    env,
  });
  expect(OkCliCommand.resolve({ env: {} }).runnerInvocation(['mcp'])).toEqual({
    cliArgs: ['openknowledge', 'mcp'],
    cliEnv: {},
  });
});
