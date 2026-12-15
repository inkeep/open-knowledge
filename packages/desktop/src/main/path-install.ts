import { spawn as nodeSpawn } from 'node:child_process';
import {
  constants as fsConstants,
  copyFileSync as fsCopyFileSync,
  existsSync as fsExistsSync,
  lstatSync as fsLstatSync,
  mkdirSync as fsMkdirSync,
  readFileSync as fsReadFileSync,
  readlinkSync as fsReadlinkSync,
  renameSync as fsRenameSync,
  rmdirSync as fsRmdirSync,
  rmSync as fsRmSync,
  symlinkSync as fsSymlinkSync,
  unlinkSync as fsUnlinkSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import { posix } from 'node:path';
import type { PathDiscovery, PathInstallConsent, PathInstallMarker } from '@inkeep/openknowledge';
import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  isDevChannel,
  pathShimBinDir,
  pathShimBlockLabel,
  pathShimFishConfFileName,
  pathShimHomeDirName,
  pathShimMarkerPath,
  retiredPathShimBlockLabels,
  retiredPathShimFishConfFileNames,
} from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { cshLoginProbeArgs } from '@inkeep/openknowledge-core/handoff';
import { DESKTOP_VARIANT } from '../shared/desktop-variant.ts';
import type {
  IntegrationsPathStatus,
  McpWiringPathInstallDescriptor,
} from '../shared/ipc-channels.ts';
import { commandWrapperPathInBundle } from './bundle-paths.ts';
import { classifyInstallShape } from './install-shape.ts';

const { basename, dirname, join } = posix;

const CHANNEL: DesktopProductName = isDevChannel(process.env) ? 'dev' : DESKTOP_VARIANT.name;
const PRODUCT = DESKTOP_PRODUCTS[CHANNEL];
const COMMAND = PRODUCT.cliCommandName;
const RETIRED_COMMANDS: readonly string[] = PRODUCT.retiredCliCommandNames;
const CLI_HOME_PREFIX = pathShimHomeDirName(CHANNEL);
const FISH_CONF_NAME = pathShimFishConfFileName(CHANNEL);
const RETIRED_FISH_CONF_NAMES = retiredPathShimFishConfFileNames(CHANNEL);
const CLI_BLOCK_NAME = pathShimBlockLabel(CHANNEL);
const RETIRED_BLOCK_LABELS = retiredPathShimBlockLabels(CHANNEL);
const BLOCK_LABELS = [CLI_BLOCK_NAME, ...RETIRED_BLOCK_LABELS];
const blockBegin = (label: string) => `# >>> ${label} >>>`;
const blockEnd = (label: string) => `# <<< ${label} <<<`;
const BEGIN = blockBegin(CLI_BLOCK_NAME);
const END = blockEnd(CLI_BLOCK_NAME);
const EVERY_BLOCK_RE = new RegExp(
  `^# >>> (${BLOCK_LABELS.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}) >>>\\n[\\s\\S]*?^# <<< \\1 <<<\\n?`,
  'gm',
);

function holdsBlockUnder(labels: readonly string[], text: string): boolean {
  return labels.some((label) => text.includes(blockBegin(label)) && text.includes(blockEnd(label)));
}

function holdsManagedBlock(text: string): boolean {
  return holdsBlockUnder(BLOCK_LABELS, text);
}

export const PATH_INSTALL_COMMAND_NAME = COMMAND;

export function pathInstallMarkerPath(
  home: string,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  return pathShimMarkerPath(CHANNEL, home, platform, env.XDG_CONFIG_HOME);
}

function legacyMarkerPath(
  home: string,
  fs: PathInstallFsOps,
  platform: string = process.platform,
): string | null {
  const path =
    CHANNEL === 'stable' && platform === 'linux' ? pathShimMarkerPath(CHANNEL, home) : null;
  return path !== null && fs.existsSync(path) ? path : null;
}

interface PathMarkerLocation {
  home: string;
  platform?: string;
  env?: Record<string, string | undefined>;
}

interface PathInstallFsOps {
  copyFileSync(source: string, destination: string, flags: number): void;
  rmdirSync(path: string): void;
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, content: string): void;
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  unlinkSync(path: string): void;
  symlinkSync(target: string, path: string): void;
  renameSync(oldPath: string, newPath: string): void;
  readlinkSync(path: string): string;
  lstatSync(path: string): { isSymbolicLink(): boolean };
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
}

const defaultFsOps: PathInstallFsOps = {
  copyFileSync: (source, destination, flags) => fsCopyFileSync(source, destination, flags),
  rmdirSync: (path) => fsRmdirSync(path),
  existsSync: (path) => fsExistsSync(path),
  readFileSync: (path, encoding) => fsReadFileSync(path, encoding),
  writeFileSync: (path, content) => fsWriteFileSync(path, content),
  mkdirSync: (path, options) => fsMkdirSync(path, options),
  unlinkSync: (path) => fsUnlinkSync(path),
  symlinkSync: (target, path) => fsSymlinkSync(target, path),
  renameSync: (oldPath, newPath) => fsRenameSync(oldPath, newPath),
  readlinkSync: (path) => fsReadlinkSync(path),
  lstatSync: (path) => fsLstatSync(path),
  rmSync: (path, options) => fsRmSync(path, options),
};

interface PathInstallLogger {
  event(payload: { event: string; [key: string]: unknown }): void;
}

const DEFAULT_LOGGER: PathInstallLogger = {
  event: (payload) => console.warn(JSON.stringify(payload)),
};

export type EnsureCliOnPathResult =
  | { status: 'skipped'; reason: string }
  | { status: 'healthy-current'; marker: PathInstallMarker }
  | { status: 'installed'; marker: PathInstallMarker; summary: string }
  | { status: 'installed-silent'; marker: PathInstallMarker }
  | {
      status: 'installed-partial';
      marker: PathInstallMarker;
      summary: string;
      error: string;
      failedRcFiles: string[];
      alreadyReported: boolean;
    }
  | { status: 'failed-all'; error: string };

export type StartupToastPathLeg =
  | { status: 'none' }
  | { status: 'installed'; summary: string }
  | { status: 'partial'; summary: string }
  | { status: 'failed'; summary: string };

export function computePathLeg(result: EnsureCliOnPathResult): StartupToastPathLeg {
  switch (result.status) {
    case 'installed':
      return { status: 'installed', summary: result.summary };
    case 'failed-all':
      return { status: 'failed', summary: result.error };
    case 'installed-partial':
      if (!result.alreadyReported) return { status: 'partial', summary: result.error };
      return result.summary ? { status: 'installed', summary: result.summary } : { status: 'none' };
    case 'installed-silent':
    case 'healthy-current':
    case 'skipped':
      return { status: 'none' };
    default: {
      const _exhaustive: never = result;
      throw new Error(
        `unhandled ensureCliOnPath status: ${(_exhaustive as { status: string }).status}`,
      );
    }
  }
}

export function pathInstallOutcome(
  result: Exclude<EnsureCliOnPathResult, { status: 'skipped' }>,
): { ok: true } | { ok: false; error: string; partial?: true } {
  switch (result.status) {
    case 'installed':
    case 'installed-silent':
    case 'healthy-current':
      return { ok: true };
    case 'installed-partial':
      return { ok: false, error: result.error, partial: true };
    case 'failed-all':
      return { ok: false, error: result.error };
    default: {
      const _exhaustive: never = result;
      throw new Error(
        `unhandled ensureCliOnPath status: ${(_exhaustive as { status: string }).status}`,
      );
    }
  }
}

interface EnsureCliOnPathOpts {
  executablePath: string;
  isPackaged: boolean;
  platform: 'darwin' | 'win32' | 'linux' | string;
  forceEnv?: string | null | undefined;
  reclaimDisableEnv?: string | null | undefined;
  env?: Record<string, string | undefined>;
  home: string;
  bundleVersion: string;
  fs?: PathInstallFsOps;
  spawn?: (
    command: string,
    args: string[],
    opts: { timeoutMs: number; env: Record<string, string | undefined> },
  ) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;
  logger?: PathInstallLogger;
  now?: () => Date;
  consentDecision?: PathInstallConsent;
}

function readMarker(
  location: PathMarkerLocation,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): PathInstallMarker | null {
  const { home, platform, env } = location;
  const current = pathInstallMarkerPath(home, platform, env);
  const path = fs.existsSync(current) ? current : legacyMarkerPath(home, fs, platform);
  if (path === null) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path, 'utf8')) as PathInstallMarker;
    if (parsed?.version !== 1) {
      logger.event({ event: 'path-install-marker-version-unknown', foundVersion: parsed?.version });
      return null;
    }
    if (
      parsed.consent !== undefined &&
      parsed.consent?.status !== 'granted' &&
      parsed.consent?.status !== 'declined'
    ) {
      logger.event({ event: 'path-install-marker-consent-invalid' });
      return { ...parsed, consent: undefined };
    }
    return parsed;
  } catch (err) {
    logger.event({
      event: 'path-install-marker-read-failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function writeMarker(
  location: PathMarkerLocation,
  marker: PathInstallMarker,
  fs: PathInstallFsOps,
): void {
  const path = pathInstallMarkerPath(location.home, location.platform, location.env);
  fs.mkdirSync(dirname(path), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(path), { home: location.home }),
  });
  fs.writeFileSync(path, `${JSON.stringify(marker, null, 2)}\n`);
}

function migrateLinuxMarker(
  location: PathMarkerLocation,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): void {
  if (CHANNEL !== 'stable' || location.platform !== 'linux') return;
  const { home, platform, env } = location;
  const current = pathInstallMarkerPath(home, platform, env);
  if (fs.existsSync(current)) return;
  const legacy = legacyMarkerPath(home, fs, platform);
  if (legacy === null || readMarker(location, fs, logger) === null) return;
  fs.mkdirSync(dirname(current), { recursive: true });
  try {
    fs.copyFileSync(legacy, current, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
  try {
    fs.unlinkSync(legacy);
  } catch (error) {
    logger.event({
      event: 'path-install-legacy-marker-retained',
      path: legacy,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  for (const directory of [
    join(home, 'Library', 'Application Support', 'OpenKnowledge'),
    join(home, 'Library', 'Application Support'),
    join(home, 'Library'),
  ]) {
    try {
      fs.rmdirSync(directory);
    } catch (error) {
      logger.event({
        event: 'path-install-legacy-marker-directory-retained',
        path: directory,
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
  }
  logger.event({ event: 'path-install-marker-migrated' });
}

function managedBinDir(home: string): string {
  return pathShimBinDir(CHANNEL, home);
}

function envShim(home: string): string {
  return join(home, CLI_HOME_PREFIX, 'env.sh');
}

function envShimContent(): string {
  return `# ${DESKTOP_PRODUCTS[CHANNEL].productName} CLI environment — managed file, do not edit.\ncase ":\${PATH}:" in\n  *:"\${HOME}/${CLI_HOME_PREFIX}/bin":*) ;;\n  *) export PATH="\${HOME}/${CLI_HOME_PREFIX}/bin:\${PATH}" ;;\nesac\n`;
}

function fishConfPath(home: string): string {
  return join(home, '.config', 'fish', 'conf.d', FISH_CONF_NAME);
}

function retiredFishConfPaths(home: string): string[] {
  return RETIRED_FISH_CONF_NAMES.map((name) => join(home, '.config', 'fish', 'conf.d', name));
}

function currentRcPath(path: string, home: string): string {
  return retiredFishConfPaths(home).includes(path) ? fishConfPath(home) : path;
}

function retiredCommandLinkPaths(home: string): string[] {
  const homeDirs = [...new Set([CLI_HOME_PREFIX, ...PRODUCT.retiredUserHomeDirNames])];
  return homeDirs.flatMap((dir) => RETIRED_COMMANDS.map((name) => join(home, dir, 'bin', name)));
}

const MANAGED_HINT =
  '# ! Contents within this block are managed by OpenKnowledge. Do not edit.\n# ! Delete this whole block to opt out — OpenKnowledge will not re-add it.';

const ENV_SHIM_REFERENCE = `"$HOME/${CLI_HOME_PREFIX}/env.sh"`;
const BIN_DIR_REFERENCE = `"$HOME/${CLI_HOME_PREFIX}/bin"`;

function block(): string {
  return `${BEGIN}\n${MANAGED_HINT}\n[ -f ${ENV_SHIM_REFERENCE} ] && . ${ENV_SHIM_REFERENCE}\n${END}\n`;
}

function fishBlock(): string {
  return `${BEGIN}\n${MANAGED_HINT}\nif test -d ${BIN_DIR_REFERENCE}\n  if not contains ${BIN_DIR_REFERENCE} $PATH\n    set -gx PATH ${BIN_DIR_REFERENCE} $PATH\n  end\nend\n${END}\n`;
}

function expectedRcBlock(path: string, home: string): { content: string; layoutReference: string } {
  return path === fishConfPath(home) || retiredFishConfPaths(home).includes(path)
    ? { content: fishBlock(), layoutReference: BIN_DIR_REFERENCE }
    : { content: block(), layoutReference: ENV_SHIM_REFERENCE };
}

function upgradeStaleBlocks(text: string, path: string, home: string): string {
  const { content, layoutReference } = expectedRcBlock(path, home);
  let kept = false;
  return text.replace(EVERY_BLOCK_RE, (found) => {
    if (kept) return '';
    kept = true;
    return found.startsWith(`${BEGIN}\n`) && found.includes(layoutReference) ? found : content;
  });
}

function rcTargets(
  home: string,
  shell: string | undefined,
  fs: PathInstallFsOps,
  platform: string = process.platform,
): Array<{ path: string; create: boolean }> {
  const fishConfigDir = join(home, '.config', 'fish');
  const fishDetected =
    (shell?.endsWith('/fish') ?? false) ||
    fs.existsSync(join(fishConfigDir, 'config.fish')) ||
    fs.existsSync(join(fishConfigDir, 'fish_variables'));
  const zsh = shell?.endsWith('/zsh') ?? false;
  const bash = shell?.endsWith('/bash') ?? false;
  const bashLogin =
    ['.bash_profile', '.bash_login', '.profile'].find((file) => fs.existsSync(join(home, file))) ??
    (platform === 'darwin' ? '.bash_profile' : '.profile');
  const base = [
    { path: join(home, '.zshrc'), create: zsh },
    { path: join(home, '.zprofile'), create: zsh },
    { path: join(home, bash ? bashLogin : '.bash_profile'), create: bash },
    ...(platform === 'linux' || bash ? [{ path: join(home, '.bashrc'), create: bash }] : []),
    ...(fishDetected ? [{ path: fishConfPath(home), create: true }] : []),
  ];
  return base.filter((t) => t.create || fs.existsSync(t.path));
}

function readUnlessMissing(path: string, fs: PathInstallFsOps): string | null {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

type RcBlockUpdate =
  | { status: 'current' }
  | { status: 'written' }
  | { status: 'failed'; holdsBlock: boolean };

function upsertBlock(
  path: string,
  home: string,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): RcBlockUpdate {
  let holdsBlock = false;
  try {
    const prior = readUnlessMissing(path, fs) ?? '';
    holdsBlock = holdsManagedBlock(prior);
    if (holdsBlock) {
      const next = upgradeStaleBlocks(prior, path, home);
      if (next === prior) return { status: 'current' };
      fs.writeFileSync(path, next.endsWith('\n') ? next : `${next}\n`);
      return { status: 'written' };
    }
    fs.mkdirSync(dirname(path), { recursive: true });
    const sep =
      prior === '' ? '' : prior.endsWith('\n\n') ? '' : prior.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(path, `${prior}${sep}${expectedRcBlock(path, home).content}\n`);
    return { status: 'written' };
  } catch (err) {
    logger.event({
      event: 'path-install-rc-update-failed',
      path,
      code: (err as NodeJS.ErrnoException).code,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'failed', holdsBlock };
  }
}

function rcBlockHealthy(path: string, fs: PathInstallFsOps): boolean {
  const text = readUnlessMissing(path, fs);
  if (text === null) return false;
  return holdsManagedBlock(text);
}

function logProbeReadFailed(path: string, err: unknown, logger: PathInstallLogger): void {
  logger.event({
    event: 'path-install-probe-read-failed',
    path,
    code: (err as NodeJS.ErrnoException).code,
    error: err instanceof Error ? err.message : String(err),
  });
}

function probeRcBlock(
  path: string,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): 'held' | 'not-held' | 'unreadable' {
  try {
    return rcBlockHealthy(path, fs) ? 'held' : 'not-held';
  } catch (err) {
    logProbeReadFailed(path, err, logger);
    return 'unreadable';
  }
}

function readProbe(path: string, fs: PathInstallFsOps, logger: PathInstallLogger): string | null {
  try {
    return readUnlessMissing(path, fs);
  } catch (err) {
    logProbeReadFailed(path, err, logger);
    return null;
  }
}

function rcBlockCurrent(
  path: string,
  home: string,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): boolean {
  const text = readProbe(path, fs, logger);
  if (text === null) return false;
  return holdsManagedBlock(text) && upgradeStaleBlocks(text, path, home) === text;
}

function envShimCurrent(home: string, fs: PathInstallFsOps, logger: PathInstallLogger): boolean {
  return readProbe(envShim(home), fs, logger) === envShimContent();
}

function tildify(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function tildifyList(paths: readonly string[], home: string): string {
  return paths.map((p) => tildify(p, home)).join(', ');
}

function checkPermissions(paths: readonly string[]): string {
  return `Check ${paths.length === 1 ? 'its' : 'their'} permissions`;
}

function linkPointsTo(
  path: string,
  target: string,
  fs: PathInstallFsOps,
  logger?: PathInstallLogger,
): boolean {
  try {
    return fs.readlinkSync(path) === target;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EINVAL') {
      logger?.event({
        event: 'path-install-readlink-unexpected-error',
        path,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  }
}

function canonicalHealthy(
  home: string,
  wrapper: string,
  fs: PathInstallFsOps,
  logger?: PathInstallLogger,
): boolean {
  return linkPointsTo(join(managedBinDir(home), COMMAND), wrapper, fs, logger);
}

function replaceSymlinkAtomic(link: string, wrapper: string, fs: PathInstallFsOps): void {
  const tmp = `${link}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.unlinkSync(tmp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.symlinkSync(wrapper, tmp);
  try {
    fs.renameSync(tmp, link);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function installCanonical(home: string, wrapper: string, fs: PathInstallFsOps): void {
  const bin = managedBinDir(home);
  fs.mkdirSync(bin, { recursive: true, mode: cloudStateDirectoryMode(bin, { home: home }) });
  replaceSymlinkAtomic(join(bin, COMMAND), wrapper, fs);
}

export async function defaultSpawn(
  command: string,
  args: string[],
  opts: { timeoutMs: number; env: Record<string, string | undefined> },
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>(
    (resolve) => {
      const child = nodeSpawn(command, args, {
        env: opts.env as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.unref();
      let stdout = '';
      let stderr = '';
      let hardKill: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        child.stdout.removeAllListeners('data');
        child.stderr.removeAllListeners('data');
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill();
        hardKill = setTimeout(() => child.kill('SIGKILL'), 1000);
        hardKill.unref();
        resolve({ code: null, stdout, stderr, timedOut: true });
      }, opts.timeoutMs);
      timer.unref();
      child.stdout.on('data', (d) => {
        stdout += String(d);
      });
      child.stderr.on('data', (d) => {
        stderr += String(d);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (hardKill) clearTimeout(hardKill);
        resolve({ code, stdout, stderr });
      });
    },
  );
}

async function discoverRealInteractivePath(
  opts: EnsureCliOnPathOpts,
): Promise<PathDiscovery | null> {
  const env = opts.env ?? process.env;
  const shell = env.SHELL ?? (opts.platform === 'linux' ? '/bin/bash' : '/bin/zsh');
  const spawn = opts.spawn ?? defaultSpawn;
  const logger = opts.logger ?? DEFAULT_LOGGER;
  try {
    const begin = '__OK_PATH_BEGIN__';
    const end = '__OK_PATH_END__';
    const cshArgs = cshLoginProbeArgs(
      shell,
      'interactive-login',
      `printf %s ${begin} "$PATH" ${end}`,
    );
    const args = cshArgs ?? ['-ilc', 'printf %s "$PATH"'];
    // oxlint-disable-next-line ok/require-windowshide-on-spawn -- injected command-runner seam; defaultSpawn owns child_process options
    const result = await spawn(shell, args, { timeoutMs: 2000, env });
    if (result.code !== 0 || result.timedOut || !result.stdout) {
      logger.event({
        event: 'path-discovery-failed',
        shell,
        code: result.code,
        timedOut: result.timedOut ?? false,
      });
      return null;
    }
    let path = result.stdout;
    if (cshArgs) {
      const start = path.lastIndexOf(begin);
      const finish = path.indexOf(end, start + begin.length);
      if (start < 0 || finish <= start + begin.length) {
        logger.event({
          event: 'path-discovery-failed',
          shell,
          reason: 'marker-missing',
        });
        return null;
      }
      path = path.slice(start + begin.length, finish);
    }
    const pathEntries = path.split(':').filter(Boolean);
    const binDir = managedBinDir(opts.home);
    return {
      capturedAt: (opts.now?.() ?? new Date()).toISOString(),
      pathEntries,
      shellUsed: shell,
      okBinAlreadyOnPath: pathEntries.includes(binDir),
    };
  } catch (err) {
    logger.event({
      event: 'path-discovery-failed',
      shell,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function removeRecordedExtraSymlinks(
  recorded: PathInstallMarker['extraSymlinks'],
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): { remaining: PathInstallMarker['extraSymlinks']; removedPaths: string[] } {
  const remaining: PathInstallMarker['extraSymlinks'] = [];
  const removedPaths: string[] = [];
  for (const entry of recorded) {
    try {
      const stat = fs.lstatSync(entry.path);
      if (!stat.isSymbolicLink() || fs.readlinkSync(entry.path) !== entry.target) continue;
      fs.unlinkSync(entry.path);
      removedPaths.push(entry.path);
      logger.event({ event: 'path-install-extra-symlink-removed', path: entry.path });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      remaining.push(entry);
      logger.event({
        event: 'path-install-extra-symlink-remove-failed',
        path: entry.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { remaining, removedPaths };
}

function commandWrapperFor(platform: string, executablePath: string): string {
  return commandWrapperPathInBundle(executablePath, DESKTOP_VARIANT.name, platform);
}

function commandNeedsFix(
  home: string,
  platform: string,
  executablePath: string,
  env: Record<string, string | undefined>,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): boolean {
  const shape = classifyInstallShape(platform, executablePath, env);
  if (shape.kind === 'appimage' || shape.kind === 'unsupported') return false;
  const wrapper = commandWrapperFor(platform, executablePath);
  return !canonicalHealthy(home, wrapper, fs, logger) || !envShimCurrent(home, fs, logger);
}

function ourWrapperTargets(
  wrapper: string,
  shapeWrapper: string,
  prior: PathInstallMarker | null,
): Set<string> {
  const binDir = dirname(wrapper);
  return new Set([
    wrapper,
    shapeWrapper,
    ...(prior?.bundleWrapperPath ? [prior.bundleWrapperPath] : []),
    ...[COMMAND, ...RETIRED_COMMANDS].map((name) => join(binDir, `${name}.sh`)),
  ]);
}

function retiredCommandLinks(
  home: string,
  targets: ReadonlySet<string>,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
  createdAt: string,
): PathInstallMarker['extraSymlinks'] {
  const links: PathInstallMarker['extraSymlinks'] = [];
  for (const path of retiredCommandLinkPaths(home)) {
    try {
      if (!fs.lstatSync(path).isSymbolicLink()) continue;
      const target = fs.readlinkSync(path);
      if (targets.has(target)) links.push({ path, target, createdAt, kind: 'created' });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      logger.event({
        event: 'path-install-retired-command-probe-failed',
        path,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return links;
}

function retiredFishConfsHoldingBlock(
  home: string,
  fs: PathInstallFsOps,
  logger: PathInstallLogger,
): string[] {
  return retiredFishConfPaths(home).filter((path) => {
    const text = readProbe(path, fs, logger);
    return text !== null && holdsManagedBlock(text);
  });
}

function retireFishConf(path: string, fs: PathInstallFsOps, logger: PathInstallLogger): boolean {
  try {
    const text = readUnlessMissing(path, fs);
    if (text === null) return true;
    const rest = text.replace(EVERY_BLOCK_RE, '');
    if (rest.trim() === '') fs.unlinkSync(path);
    else fs.writeFileSync(path, rest);
    logger.event({ event: 'path-install-retired-fish-conf-removed', path });
    return true;
  } catch (err) {
    logger.event({
      event: 'path-install-retired-fish-conf-remove-failed',
      path,
      code: (err as NodeJS.ErrnoException).code,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function listNames(names: readonly string[]): string {
  return names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export async function ensureCliOnPath(opts: EnsureCliOnPathOpts): Promise<EnsureCliOnPathResult> {
  const {
    executablePath,
    isPackaged,
    platform,
    forceEnv,
    reclaimDisableEnv,
    home,
    bundleVersion,
    fs = defaultFsOps,
    logger = DEFAULT_LOGGER,
    consentDecision: consent,
  } = opts;
  if (consent?.status !== 'granted')
    return {
      status: 'skipped',
      reason: consent === undefined ? 'consent-required' : 'consent-declined',
    };
  if (reclaimDisableEnv === '1') return { status: 'skipped', reason: 'reclaim-disabled' };
  if (platform === 'win32') return { status: 'skipped', reason: 'installer-managed' };
  if (platform !== 'darwin' && platform !== 'linux')
    return { status: 'skipped', reason: 'platform' };
  if (!isPackaged && forceEnv !== '1') return { status: 'skipped', reason: 'dev-mode' };
  const shape = classifyInstallShape(platform, executablePath, opts.env ?? process.env);
  if (shape.kind === 'appimage') return { status: 'skipped', reason: 'appimage-ephemeral' };
  if (shape.kind === 'unsupported') return { status: 'skipped', reason: 'bad-executable-path' };

  const wrapper = commandWrapperFor(platform, executablePath);
  try {
    migrateLinuxMarker(opts, fs, logger);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.event({ event: 'path-install-marker-migration-failed', error: message });
    return { status: 'failed-all', error: message };
  }
  const prior = readMarker(opts, fs, logger);

  let phase:
    | 'installCanonical'
    | 'writeEnvShim'
    | 'discoverPath'
    | 'checkRcHealth'
    | 'upsertRcBlocks'
    | 'cleanupExtraSymlinks'
    | 'writeMarker' = 'installCanonical';
  try {
    logger.event({ event: 'path-install-check-started' });
    const nowIso = (opts.now?.() ?? new Date()).toISOString();
    const recordedExtraSymlinks = prior?.extraSymlinks ?? [];
    const retiredLinks = retiredCommandLinks(
      home,
      ourWrapperTargets(wrapper, shape.wrapperPath, prior),
      fs,
      logger,
      nowIso,
    ).filter((link) => !recordedExtraSymlinks.some((entry) => entry.path === link.path));
    installCanonical(home, wrapper, fs);
    phase = 'writeEnvShim';
    const shim = envShim(home);
    fs.mkdirSync(dirname(shim), {
      recursive: true,
      mode: cloudStateDirectoryMode(dirname(shim), { home: home }),
    });
    fs.writeFileSync(shim, envShimContent());

    phase = 'discoverPath';
    const discovery = await discoverRealInteractivePath(opts);
    phase = 'checkRcHealth';
    const clearedOptOuts = (prior?.rcOptOuts ?? []).length;
    if (clearedOptOuts > 0) {
      logger.event({ event: 'path-install-rc-opt-outs-cleared', count: clearedOptOuts });
    }
    const shellTargets = rcTargets(home, (opts.env ?? process.env).SHELL, fs, platform);
    const retiredFishConfs = retiredFishConfsHoldingBlock(home, fs, logger);
    const fishTarget = fishConfPath(home);
    const targets = [
      ...shellTargets,
      ...(retiredFishConfs.length > 0 && !shellTargets.some((t) => t.path === fishTarget)
        ? [{ path: fishTarget, create: true }]
        : []),
    ];
    const priorRcFiles = [
      ...new Set((prior?.rcFiles ?? []).map((path) => currentRcPath(path, home))),
    ];
    phase = 'upsertRcBlocks';
    const rcFiles: string[] = [];
    const rcPending: string[] = [];
    const changedRcFiles: string[] = [];
    const rcFailures: string[] = [];
    const outdatedRcFailures: string[] = [];
    const applyUpdate = (path: string, update: RcBlockUpdate): void => {
      if (update.status === 'written') changedRcFiles.push(path);
      if (update.status !== 'failed') return;
      rcFailures.push(path);
      if (update.holdsBlock) outdatedRcFailures.push(path);
    };
    rcFiles.push(...priorRcFiles);
    const upserted = new Set<string>();
    for (const target of targets) {
      if (upserted.has(target.path)) continue;
      upserted.add(target.path);
      const update = upsertBlock(target.path, home, fs, logger);
      applyUpdate(target.path, update);
      if (rcFiles.includes(target.path)) continue;
      if (update.status === 'failed' && !update.holdsBlock) rcPending.push(target.path);
      else rcFiles.push(target.path);
    }
    for (const file of priorRcFiles) {
      if (upserted.has(file)) continue;
      if (probeRcBlock(file, fs, logger) === 'not-held') continue;
      applyUpdate(file, upsertBlock(file, home, fs, logger));
    }
    if (retiredFishConfs.length > 0 && !rcFailures.includes(fishTarget)) {
      for (const path of retiredFishConfs) {
        if (retireFishConf(path, fs, logger)) continue;
        rcFailures.push(path);
        rcFiles.push(path);
      }
    }
    phase = 'cleanupExtraSymlinks';
    const cleanup = removeRecordedExtraSymlinks(
      [...recordedExtraSymlinks, ...retiredLinks],
      fs,
      logger,
    );
    const retiredLinkPaths = new Set(retiredCommandLinkPaths(home));
    const removedRetiredNames = new Set(
      cleanup.removedPaths.filter((path) => retiredLinkPaths.has(path)).map((p) => basename(p)),
    );
    const removedRetiredCommands = RETIRED_COMMANDS.filter((name) => removedRetiredNames.has(name));
    const removedLeftovers = cleanup.removedPaths.filter((path) => !retiredLinkPaths.has(path));
    phase = 'writeMarker';
    const marker: PathInstallMarker = {
      version: 1,
      installedAt: nowIso,
      bundleVersion,
      bundleWrapperPath: wrapper,
      binDir: managedBinDir(home),
      envShimPath: shim,
      rcFiles,
      rcOptOuts: [],
      rcPending,
      rcFailuresReported: rcFailures,
      pathDiscovery: discovery,
      extraSymlinks: cleanup.remaining,
      consent,
    };
    writeMarker(opts, marker, fs);
    if (consent.status !== prior?.consent?.status) {
      logger.event({
        event: 'path-install-consent-granted',
        source: 'dialog',
        rcTargetCount: targets.length,
      });
    }
    logger.event({ event: 'path-install-symlink-success', binDir: marker.binDir });
    if (changedRcFiles.length > 0)
      logger.event({ event: 'path-install-rc-append-success', rcFiles: changedRcFiles });
    const retiredNotice = `Removed the ${listNames(removedRetiredCommands)} command${
      removedRetiredCommands.length > 1 ? 's' : ''
    }.`;
    const retiredCommandRemoved = removedRetiredCommands.length > 0;
    const useCommandNotice = `Use ${COMMAND} instead.`;
    const leftoverNotices =
      removedLeftovers.length > 0
        ? [`Removed ${removedLeftovers.length} leftover symlink(s) created by an older version.`]
        : [];
    const parts = [
      ...(changedRcFiles.length > 0
        ? [`Added ${COMMAND} to your PATH — managed block in ${tildifyList(changedRcFiles, home)}.`]
        : []),
      ...(retiredCommandRemoved ? [retiredNotice, useCommandNotice] : []),
      ...leftoverNotices,
    ];
    if (rcFailures.length > 0) {
      logger.event({ event: 'path-install-installed-partial', failedRcFiles: rcFailures });
      const heldRcFiles = rcFiles.filter((file) => !rcFailures.includes(file));
      return {
        status: 'installed-partial',
        marker,
        summary: parts.join(' '),
        error: [
          `Couldn't update ${tildifyList(rcFailures, home)}. ${checkPermissions(rcFailures)}.`,
          ...(outdatedRcFailures.length > 0
            ? [`The managed block in ${tildifyList(outdatedRcFailures, home)} is out of date.`]
            : []),
          heldRcFiles.length > 0
            ? `${COMMAND} is on your PATH through the managed block in ${tildifyList(heldRcFiles, home)}.`
            : 'No shell file has a current managed block yet.',
          ...(retiredCommandRemoved
            ? [retiredNotice, ...(heldRcFiles.length > 0 ? [useCommandNotice] : [])]
            : []),
          ...leftoverNotices,
          "Fix the file's permissions, then try again.",
        ].join(' '),
        failedRcFiles: rcFailures,
        alreadyReported: false,
      };
    }
    if (parts.length === 0) return { status: 'installed-silent', marker };
    return { status: 'installed', marker, summary: parts.join(' ') };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    logger.event({ event: 'path-install-failed-all', phase, error, stack });
    return { status: 'failed-all', error };
  }
}

export function computePathInstallStatus(opts: {
  home: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  executablePath: string | undefined;
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
}): IntegrationsPathStatus {
  const { home, fs = defaultFsOps, logger = DEFAULT_LOGGER } = opts;
  const marker = readMarker(opts, fs, logger);
  const rcOptOuts = marker?.rcOptOuts ?? [];
  const addTargets = rcTargets(home, (opts.env ?? process.env).SHELL, fs, opts.platform);
  const targets = addTargets.filter((target) => !rcOptOuts.includes(target.path));
  const shellDetected = addTargets.length > 0;
  const rcFilesToTouch = addTargets.map((target) => tildify(target.path, home));
  const pendingRcFiles = marker?.rcPending ?? [];
  if (pendingRcFiles.length > 0) {
    return {
      commandName: COMMAND,
      shellDetected,
      rcFilesToTouch,
      state: 'pending',
      pendingRcFiles: pendingRcFiles.map((path) => tildify(path, home)),
    };
  }
  const outdatedRcFiles = (marker?.rcFiles ?? []).filter(
    (path) => probeRcBlock(path, fs, logger) === 'held' && !rcBlockCurrent(path, home, fs, logger),
  );
  if (outdatedRcFiles.length > 0) {
    return {
      commandName: COMMAND,
      shellDetected,
      rcFilesToTouch,
      state: 'outdated',
      outdatedRcFiles: outdatedRcFiles.map((path) => tildify(path, home)),
    };
  }
  const candidates = new Set<string>([
    ...targets.map((target) => target.path),
    ...(marker?.rcFiles ?? []),
  ]);
  const installed = [...candidates].some((path) => probeRcBlock(path, fs, logger) === 'held');
  const missingRcBlock =
    marker !== null &&
    targets.some(
      (target) =>
        !marker.rcFiles.includes(target.path) &&
        probeRcBlock(target.path, fs, logger) === 'not-held',
    );
  const needsFix =
    installed &&
    marker?.consent?.status !== 'declined' &&
    (missingRcBlock ||
      (opts.executablePath !== undefined &&
        commandNeedsFix(
          home,
          opts.platform ?? process.platform,
          opts.executablePath,
          opts.env ?? process.env,
          fs,
          logger,
        )));
  return {
    commandName: COMMAND,
    shellDetected,
    rcFilesToTouch,
    state: installed ? 'installed' : 'not-installed',
    ...(needsFix ? { needsFix: true as const } : {}),
  };
}

export function isTerminalCommandOn(opts: {
  home: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
}): boolean {
  const marker = readMarker(opts, opts.fs ?? defaultFsOps, opts.logger ?? DEFAULT_LOGGER);
  if (marker?.consent?.status === 'declined') return false;
  return computePathInstallStatus({ ...opts, executablePath: undefined }).state !== 'not-installed';
}

export function computePathInstallDescriptor(opts: {
  home: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  executablePath: string | undefined;
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
}): McpWiringPathInstallDescriptor {
  const { shellDetected, rcFilesToTouch, state, needsFix } = computePathInstallStatus(opts);
  const installerOwnsPath = (opts.platform ?? process.platform) === 'win32';
  return {
    commandName: COMMAND,
    shellDetected: shellDetected && !installerOwnsPath,
    rcFilesToTouch,
    alreadyInstalled: installerOwnsPath || (state === 'installed' && needsFix !== true),
  };
}

export function markPathFailuresReported(opts: {
  home: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  pass: PathInstallMarker;
  failedRcFiles: readonly string[];
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
}): void {
  const { fs = defaultFsOps, logger = DEFAULT_LOGGER } = opts;
  const marker = readMarker(opts, fs, logger);
  if (!marker || JSON.stringify(marker) !== JSON.stringify(opts.pass)) return;
  try {
    writeMarker(opts, { ...marker, rcFailuresReported: [...opts.failedRcFiles] }, fs);
  } catch (err) {
    logger.event({
      event: 'path-install-report-record-failed',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function pathReportOnDelivery(opts: {
  home: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  result: EnsureCliOnPathResult;
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
}): (() => void) | undefined {
  const { result } = opts;
  if (result.status !== 'installed-partial' || result.alreadyReported) return undefined;
  return () =>
    markPathFailuresReported({
      home: opts.home,
      platform: opts.platform,
      env: opts.env,
      pass: result.marker,
      failedRcFiles: result.failedRcFiles,
      fs: opts.fs,
      logger: opts.logger,
    });
}

export type RemovePathShimResult =
  | { status: 'removed'; strippedFiles: string[] }
  | { status: 'not-installed' }
  | { status: 'failed'; error: string };

function logRcBlockRemoveFailed(path: string, err: unknown, logger: PathInstallLogger): void {
  logger.event({
    event: 'path-install-rc-block-remove-failed',
    path,
    code: (err as NodeJS.ErrnoException).code,
    error: err instanceof Error ? err.message : String(err),
  });
}

function logRemoveFailed(err: unknown, logger: PathInstallLogger): void {
  logger.event({
    event: 'path-install-remove-failed',
    error: err instanceof Error ? err.message : String(err),
  });
}

function consentRecord(home: string, at: string): PathInstallMarker {
  return {
    version: 1,
    installedAt: at,
    bundleVersion: '',
    bundleWrapperPath: '',
    binDir: managedBinDir(home),
    envShimPath: envShim(home),
    rcFiles: [],
    rcOptOuts: [],
    pathDiscovery: null,
    extraSymlinks: [],
  };
}

export function removePathShimFromRcFiles(opts: {
  home: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  fs?: PathInstallFsOps;
  logger?: PathInstallLogger;
  now?: () => Date;
}): RemovePathShimResult {
  const { home, fs = defaultFsOps, logger = DEFAULT_LOGGER } = opts;
  const marker = readMarker(opts, fs, logger);
  const okOwnedFishConfs = [fishConfPath(home), ...retiredFishConfPaths(home)];
  const candidates = new Set<string>([
    ...rcTargets(home, (opts.env ?? process.env).SHELL, fs, opts.platform).map(
      (target) => target.path,
    ),
    ...(marker?.rcFiles ?? []),
    ...okOwnedFishConfs,
  ]);
  const unreadable: string[] = [];
  const edits: Array<{ path: string; next: string }> = [];
  for (const path of candidates) {
    let prior: string | null;
    try {
      prior = readUnlessMissing(path, fs);
    } catch (err) {
      logRcBlockRemoveFailed(path, err, logger);
      unreadable.push(path);
      continue;
    }
    if (prior === null) continue;
    const next = prior.replace(EVERY_BLOCK_RE, '');
    if (next !== prior) edits.push({ path, next });
  }
  if (unreadable.length > 0) {
    return {
      status: 'failed',
      error: `Couldn't read ${tildifyList(unreadable, home)}. ${checkPermissions(unreadable)}, then try again.`,
    };
  }
  if (edits.length === 0 && (marker === null || marker.consent?.status === 'declined')) {
    return { status: 'not-installed' };
  }
  const at = (opts.now?.() ?? new Date()).toISOString();
  const withdrawal: PathInstallMarker = {
    ...(marker ?? consentRecord(home, at)),
    rcFiles: [],
    rcPending: [],
    consent: { status: 'declined', at },
  };
  try {
    writeMarker(opts, withdrawal, fs);
  } catch (err) {
    logRemoveFailed(err, logger);
    const record = [pathInstallMarkerPath(home, opts.platform, opts.env)];
    return {
      status: 'failed',
      error: `Couldn't save your choice to ${tildifyList(record, home)}. ${checkPermissions(record)}, then try again.`,
    };
  }
  const strippedFiles: string[] = [];
  const unwritable: string[] = [];
  for (const { path, next } of edits) {
    try {
      if (next.trim() === '' && okOwnedFishConfs.includes(path)) {
        fs.unlinkSync(path);
      } else {
        fs.writeFileSync(path, next);
      }
    } catch (err) {
      logRcBlockRemoveFailed(path, err, logger);
      unwritable.push(path);
      continue;
    }
    strippedFiles.push(path);
    logger.event({ event: 'path-install-rc-block-removed', path: tildify(path, home) });
  }
  logger.event({
    event: 'path-install-consent-declined',
    source: 'settings',
    rcTargetCount: strippedFiles.length,
  });
  if (unwritable.length > 0) {
    try {
      writeMarker(opts, { ...withdrawal, rcFiles: unwritable }, fs);
    } catch (err) {
      logRemoveFailed(err, logger);
    }
    return {
      status: 'failed',
      error: `Couldn't remove the managed block from ${tildifyList(unwritable, home)}. ${checkPermissions(unwritable)}, then try again.`,
    };
  }
  return { status: 'removed', strippedFiles };
}
