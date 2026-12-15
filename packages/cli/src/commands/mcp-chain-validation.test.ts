import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS, type DesktopProductName } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManagedServerEntry } from './editors.ts';

const CHANNELS = ['stable', 'beta'] as const satisfies readonly DesktopProductName[];

function chainFor(channel: DesktopProductName): string {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  try {
    const args = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }).args;
    if (!Array.isArray(args) || typeof args[2] !== 'string') throw new Error('expected a chain');
    return args[2];
  } finally {
    vi.unstubAllEnvs();
  }
}

function replaceOrThrow(input: string, search: string, replacement: string): string {
  const next = input.replace(search, replacement);
  if (next === input) {
    throw new Error(`the chain no longer contains ${JSON.stringify(search)}`);
  }
  return next;
}

interface Layout {
  readonly home: string;
  readonly userBundle: string;
  readonly systemBundle: string;
  readonly linuxBundle: string;
  readonly bin: string;
}

function layoutFor(root: string, channel: DesktopProductName): Layout {
  const app = DESKTOP_PRODUCTS[channel].productName;
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return {
    home,
    userBundle: join(
      home,
      'Applications',
      `${app}.app`,
      'Contents',
      'Resources',
      'cli',
      'bin',
      'ok.sh',
    ),
    systemBundle: join(root, 'system', 'ok.sh'),
    linuxBundle: join(root, 'linux', 'ok.sh'),
    bin,
  };
}

function relocatedChain(channel: DesktopProductName, layout: Layout): string {
  const app = DESKTOP_PRODUCTS[channel].productName;
  let chain = replaceOrThrow(
    chainFor(channel),
    `"$HOME/Applications/${app}.app/Contents/Resources/cli/bin/ok.sh"`,
    `"${layout.userBundle}"`,
  );
  chain = replaceOrThrow(
    chain,
    `"/Applications/${app}.app/Contents/Resources/cli/bin/ok.sh"`,
    `"${layout.systemBundle}"`,
  );
  chain = replaceOrThrow(chain, `"/opt/${app}/resources/cli/bin/ok.sh"`, `"${layout.linuxBundle}"`);
  return chain;
}

function writeScript(path: string, body: string, mode = 0o755): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, mode);
}

function reporter(label: string): string {
  return `echo "RAN:${label}:$1:channel=$OPENKNOWLEDGE_CHANNEL"`;
}

function run(chain: string, layout: Layout) {
  const result = spawnSync('/bin/sh', ['-l', '-c', `PATH="${layout.bin}"\n${chain}`], {
    env: { HOME: layout.home, PATH: `${layout.bin}:/usr/bin:/bin` },
    encoding: 'utf8',
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

describe.each(CHANNELS)('the %s MCP launcher in a real shell', (channel) => {
  const product = DESKTOP_PRODUCTS[channel];
  const channelValue = channel === 'stable' ? '' : channel;
  let root: string;
  let layout: Layout;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), `mcp-chain-${channel}-`));
    layout = layoutFor(root, channel);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("runs the app in ~/Applications first, with this chain's channel", () => {
    writeScript(layout.userBundle, reporter('user'));
    writeScript(layout.systemBundle, reporter('system'));
    const { stdout, status } = run(relocatedChain(channel, layout), layout);
    expect(status).toBe(0);
    expect(stdout).toBe(`RAN:user:mcp:channel=${channelValue}\n`);
  });

  it('runs the system app when there is no user app', () => {
    writeScript(layout.systemBundle, reporter('system'));
    writeScript(layout.linuxBundle, reporter('linux'));
    const { stdout } = run(relocatedChain(channel, layout), layout);
    expect(stdout).toBe(`RAN:system:mcp:channel=${channelValue}\n`);
  });

  it('runs the Linux app when there is no Mac app', () => {
    writeScript(layout.linuxBundle, reporter('linux'));
    writeScript(join(layout.bin, product.cliCommandName), reporter('path'));
    const { stdout } = run(relocatedChain(channel, layout), layout);
    expect(stdout).toBe(`RAN:linux:mcp:channel=${channelValue}\n`);
  });

  it("runs this product's command on PATH when no app is installed", () => {
    writeScript(join(layout.bin, product.cliCommandName), reporter('path'));
    const { stdout, status } = run(relocatedChain(channel, layout), layout);
    expect(status).toBe(0);
    expect(stdout).toBe(`RAN:path:mcp:channel=${channelValue}\n`);
  });

  it('stops with a clear error and exit 127 when nothing is installed, even with npx on PATH', () => {
    writeScript(join(layout.bin, 'npx'), reporter('npx'));
    expect(run('command -v npx', layout).stdout).toBe(`${join(layout.bin, 'npx')}\n`);
    expect(run(`command -v ${product.cliCommandName}`, layout).status).not.toBe(0);
    const { stdout, stderr, status } = run(relocatedChain(channel, layout), layout);
    expect(status).toBe(127);
    expect(stdout).toBe('');
    expect(stderr).toContain(
      `OpenKnowledge: no installed ${product.productName} can serve your brains. Install or update ${product.productName}, then restart your editor`,
    );
  });

  it('skips a candidate that is a directory', () => {
    mkdirSync(layout.systemBundle, { recursive: true });
    writeScript(join(layout.bin, product.cliCommandName), reporter('path'));
    const { stdout } = run(relocatedChain(channel, layout), layout);
    expect(stdout).toBe(`RAN:path:mcp:channel=${channelValue}\n`);
  });

  it('skips a candidate that is not executable', () => {
    writeScript(layout.systemBundle, reporter('system'), 0o644);
    expect(run(`command -v ${product.cliCommandName}`, layout).status).not.toBe(0);
    const { stdout, status } = run(relocatedChain(channel, layout), layout);
    expect(stdout).toBe('');
    expect(status).toBe(127);
  });

  it('passes on the exit code of the app it ran, without trying the next one', () => {
    writeScript(layout.systemBundle, 'exit 42');
    writeScript(join(layout.bin, product.cliCommandName), reporter('path'));
    const { stdout, status } = run(relocatedChain(channel, layout), layout);
    expect(status).toBe(42);
    expect(stdout).toBe('');
  });
});
