import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';
import {
  ALL_EDITOR_IDS as CORE_ALL_EDITOR_IDS,
  EDITOR_LABELS as CORE_EDITOR_LABELS,
  HOSTS_WITH_USER_SKILL_DIR as CORE_HOSTS_WITH_USER_SKILL_DIR,
  type EditorId as CoreEditorId,
  piExtensionProjectPath,
} from '@inkeep/openknowledge-core/constants/editors';
import { mcpChainMarkerPrefix } from '@inkeep/openknowledge-core/constants/mcp-launcher';
import {
  CHANNEL_PRODUCTS,
  CHECKOUT_CLI_COMMAND,
  currentDesktopProduct,
  currentMcpServerName,
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  isDevChannel,
  OK_CHANNEL_ENV,
  type PackagedDesktopProductName,
  packagedDesktopProductForExecutable,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { psQuoteArg } from '@inkeep/openknowledge-core/handoff';
import { getTomlConfigEngine } from '../native/toml-config-engine.ts';
import { NPM_PACKAGES, PRE_RENAME_NPM_PACKAGE } from '../npm-package.ts';

export type EditorId = CoreEditorId;
export const ALL_EDITOR_IDS: readonly EditorId[] = CORE_ALL_EDITOR_IDS;
export const EDITOR_LABELS: Record<EditorId, string> = CORE_EDITOR_LABELS;
export const HOSTS_WITH_USER_SKILL_DIR = CORE_HOSTS_WITH_USER_SKILL_DIR;

const DEV_MCP_SERVER_COMMAND = 'node';
const DEV_MCP_ENV = {
  MCP_DEBUG: '1',
  OK_LOG_FILE: '/tmp/ok-mcp.log',
} as const;

const UNIX_CHAIN_REVISION = 7;
const WIN_CHAIN_REVISION = 6;
const PI_EXTENSION_REVISION = 4;

const OK_MCP_CHAIN_MARKER = '# ok-mcp';

function unixChainSentinel(product: DesktopProduct): string {
  return `${mcpChainMarkerPrefix('unix-chain', product.mcpChainTag)}${UNIX_CHAIN_REVISION}`;
}

function winChainSentinel(product: DesktopProduct): string {
  return `${mcpChainMarkerPrefix('windows-chain', product.mcpChainTag)}${WIN_CHAIN_REVISION}`;
}

export function unixLauncherPaths(product: DesktopProduct, home: string) {
  const bundle = `Applications/${product.productName}.app/Contents/Resources/cli/bin/ok.sh`;
  return {
    user: posix.join(home, bundle),
    system: [`/${bundle}`, `/opt/${product.productName}/resources/cli/bin/ok.sh`],
  };
}

function buildUnixChain(name: PackagedDesktopProductName): string {
  const product = DESKTOP_PRODUCTS[name];
  const app = product.productName;
  const paths = unixLauncherPaths(product, '$HOME');
  const channelLine = name === 'stable' ? '' : `\nexport ${OK_CHANNEL_ENV}=${name}`;
  return `${unixChainSentinel(product)}${channelLine}
ok_try() { [ -f "$1" ] && [ -x "$1" ] && exec "$1" mcp; }
${[paths.user, ...paths.system].map((path) => `ok_try "${path}"`).join('\n')}
CLI_ON_PATH="$(command -v ${product.cliCommandName} 2>/dev/null)" && ok_try "$CLI_ON_PATH"
echo "OpenKnowledge: no installed ${app} can serve your brains. Install or update ${app}, then restart your editor" >&2
exit 127`;
}

function buildWinChain(name: PackagedDesktopProductName): string {
  const product = DESKTOP_PRODUCTS[name];
  const cmd = `${product.cliCommandName}.cmd`;
  const channelLine = name === 'stable' ? '' : `\n$env:${OK_CHANNEL_ENV} = '${name}'`;
  return `${winChainSentinel(product)}${channelLine}
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\${cmd}'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$cli = Get-Command ${cmd} -CommandType Application -ErrorAction SilentlyContinue
if ($cli) { & $cli.Source mcp; exit $LASTEXITCODE }
[Console]::Error.WriteLine('OpenKnowledge: no installed ${product.productName} can serve your brains. Install or update ${product.productName}, then restart your editor')
exit 127`;
}

export const CHAIN_V2 = `# ok-mcp-v2
USER_BUNDLE="$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$USER_BUNDLE" ] && [ -x "$USER_BUNDLE" ] && exec "$USER_BUNDLE" mcp
BUNDLE="/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$BUNDLE" ] && [ -x "$BUNDLE" ] && exec "$BUNDLE" mcp
DEB_BUNDLE="/opt/OpenKnowledge/resources/cli/bin/ok.sh"
[ -f "$DEB_BUNDLE" ] && [ -x "$DEB_BUNDLE" ] && exec "$DEB_BUNDLE" mcp
command -v npx >/dev/null 2>&1 && exec npx -y ${PRE_RENAME_NPM_PACKAGE}@latest mcp
for d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.fnm/node-versions"/*/installation/bin "$HOME/.asdf/installs/nodejs"/*/bin /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.volta/bin"; do
  [ -f "$d/npx" ] && [ -x "$d/npx" ] && exec "$d/npx" -y ${PRE_RENAME_NPM_PACKAGE}@latest mcp
done
echo "OpenKnowledge: install OK Desktop or Node.js 24+, then restart your editor" >&2
exit 127`;

export const CHAIN_WIN_V1 = `# ok-mcp-win-v1
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\ok.cmd'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$ok = Get-Command ok.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($ok) { & $ok.Source mcp; exit $LASTEXITCODE }
$npx = Get-Command npx.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($npx) { & $npx.Source -y '${PRE_RENAME_NPM_PACKAGE}@latest' mcp; exit $LASTEXITCODE }
$dirs = @()
if ($env:ProgramFiles) { $dirs += Join-Path $env:ProgramFiles 'nodejs' }
if ($env:NVM_SYMLINK) { $dirs += $env:NVM_SYMLINK }
if ($env:LOCALAPPDATA) {
  $dirs += Join-Path $env:LOCALAPPDATA 'fnm\\aliases\\default'
  $dirs += Join-Path $env:LOCALAPPDATA 'Volta\\bin'
  $dirs += Join-Path $env:LOCALAPPDATA 'pnpm'
}
if ($env:USERPROFILE) { $dirs += Join-Path $env:USERPROFILE 'scoop\\shims' }
foreach ($d in $dirs) {
  $probe = Join-Path $d 'npx.cmd'
  if (Test-Path -LiteralPath $probe -PathType Leaf) { & $probe -y '${PRE_RENAME_NPM_PACKAGE}@latest' mcp; exit $LASTEXITCODE }
}
[Console]::Error.WriteLine('OpenKnowledge: install Node.js 24+ (npm i -g ${PRE_RENAME_NPM_PACKAGE}), then restart your editor')
exit 127`;

export const DEV_CHANNEL_LAUNCHER_REFUSAL = `A dev build writes no MCP launcher for an installed OpenKnowledge channel, because that launcher runs a released CLI. To use this checkout, point your AI tool at \`${CHECKOUT_CLI_COMMAND} mcp\` with ${OK_CHANNEL_ENV}=dev in its environment, or set ${OK_CHANNEL_ENV}=stable.`;

function launcherChannel(): PackagedDesktopProductName {
  const channel = resolveDesktopProductName();
  if (channel === 'dev') throw new Error(DEV_CHANNEL_LAUNCHER_REFUSAL);
  if (channel === 'oss')
    throw new Error(
      'OpenKnowledge-OSS needs its bundled MCP launcher. Rebuild or reopen OpenKnowledge-OSS and reconnect your AI tool.',
    );
  return channel;
}

export const CHAIN_VERSION_SENTINEL = unixChainSentinel(DESKTOP_PRODUCTS.stable);

export const CHAIN_V7 = buildUnixChain('stable');

export const CHAIN_WIN_VERSION_SENTINEL = winChainSentinel(DESKTOP_PRODUCTS.stable);

export const CHAIN_WIN_V6 = buildWinChain('stable');

export function piExtensionOwnershipMarker(product: DesktopProduct): string {
  return `// ok-pi-bridge${product.mcpChainTag}`;
}

export function piExtensionVersionSentinel(product: DesktopProduct): string {
  return `${piExtensionOwnershipMarker(product)}-v${PI_EXTENSION_REVISION}`;
}

export function piExtensionDevHeader(product: DesktopProduct): string {
  return `${piExtensionOwnershipMarker(product)}-dev`;
}

export const PI_EXTENSION_OWNERSHIP_MARKER = piExtensionOwnershipMarker(DESKTOP_PRODUCTS.stable);

export const PI_EXTENSION_VERSION_SENTINEL = piExtensionVersionSentinel(DESKTOP_PRODUCTS.stable);

export const PI_MANAGED_FILE_ENTRY_COMMAND = 'ok-pi-managed-extension';

type McpInstallMode = 'published';

export interface McpInstallOptions {
  mode?: McpInstallMode;
  platformName?: NodeJS.Platform;
  skipAvailabilityCheck?: boolean;
  replaceEntry?: boolean;
  pruneOnly?: boolean;
  home?: string;
}

export function isEntryUpToDate(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const product = currentDesktopProduct();
  const e = entry as Record<string, unknown>;
  if (product === DESKTOP_PRODUCTS.oss && e.command !== PI_MANAGED_FILE_ENTRY_COMMAND)
    return isOssEntry(e);
  const unixChainIsCurrent = (body: unknown) =>
    scriptBodyOpensWithRevision(body, unixChainSentinel(product));
  const current = { windows: winChainSentinel(product) };

  if (e.command === '/bin/sh') {
    if (!Array.isArray(e.args)) return false;
    if (e.args[0] !== '-l' || e.args[1] !== '-c') return false;
    const body = e.args[2];
    return unixChainIsCurrent(body);
  }

  if (e.command === 'powershell') {
    if (!Array.isArray(e.args)) return false;
    if (e.args[0] !== '-NoProfile' || e.args[1] !== '-NonInteractive' || e.args[2] !== '-Command') {
      return false;
    }
    const body = e.args[3];
    return scriptBodyOpensWithRevision(body, current.windows);
  }

  if (e.type === 'local' && Array.isArray(e.command)) {
    if (e.command[0] === '/bin/sh') {
      if (e.command[1] !== '-l' || e.command[2] !== '-c') return false;
      const body = e.command[3];
      return unixChainIsCurrent(body);
    }
    if (e.command[0] === 'powershell') {
      if (
        e.command[1] !== '-NoProfile' ||
        e.command[2] !== '-NonInteractive' ||
        e.command[3] !== '-Command'
      ) {
        return false;
      }
      const body = e.command[4];
      return scriptBodyOpensWithRevision(body, current.windows);
    }
    return false;
  }

  if (e.command === PI_MANAGED_FILE_ENTRY_COMMAND) {
    if (!Array.isArray(e.args)) return false;
    const text = e.args[0];
    return typeof text === 'string' && text.startsWith(piExtensionVersionSentinel(product));
  }

  return false;
}

function resolveDevCliDistPath(entryPath: string = process.argv[1]): string {
  if (!entryPath) {
    throw new Error('Cannot infer the local CLI entry because process.argv[1] is empty.');
  }

  const resolvedEntry = resolve(entryPath);
  if (basename(resolvedEntry) === 'cli.mjs' && basename(dirname(resolvedEntry)) === 'dist') {
    return resolvedEntry;
  }

  const pathParts = resolvedEntry.split(sep);
  const packagesIndex = pathParts.lastIndexOf('packages');
  if (packagesIndex === -1 || pathParts[packagesIndex + 1] !== 'cli') {
    throw new Error(
      `Cannot infer the repo root from ${resolvedEntry}. Run the local CLI from this repo so the built dist path can be derived.`,
    );
  }

  const rootParts = pathParts.slice(0, packagesIndex);
  const repoRoot = rootParts.length === 0 ? sep : rootParts.join(sep);
  return join(repoRoot, 'packages', 'cli', 'dist', 'cli.mjs');
}

function scriptBodyOpensWithRevision(value: unknown, sentinel: string): boolean {
  return (
    typeof value === 'string' && value.trimStart().split(/\r?\n/, 1)[0]?.trimEnd() === sentinel
  );
}

function ossWrapper(platform: NodeJS.Platform = process.platform): string | null {
  const exe = process.execPath;
  const path = pathApiForPlatform(platform);
  if (!path.isAbsolute(exe) || packagedDesktopProductForExecutable(exe) !== 'oss') return null;
  const parent = path.dirname(exe);
  const resources =
    platform === 'darwin'
      ? posix.join(
          parent,
          path.basename(exe) === `${DESKTOP_PRODUCTS.oss.productName} Helper`
            ? '../../../..'
            : '..',
          'Resources',
        )
      : path.join(parent, 'resources');
  const wrapper = path.join(resources, 'cli', 'bin', ossWrapperFileName(platform));
  return existsSync(wrapper) ? wrapper : null;
}

function ossWrapperFileName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${DESKTOP_PRODUCTS.oss.cliCommandName}.cmd` : 'ok.sh';
}

const NON_OSS_LINUX_INSTALL_DIRS = new Set(
  Object.values(CHANNEL_PRODUCTS)
    .filter((product) => product.productName !== DESKTOP_PRODUCTS.oss.productName)
    .flatMap((product) => [
      product.productName,
      product.packageName.replaceAll('/', ''),
      product.linuxExecutableName,
      product.linuxPackageNames.deb,
      product.linuxPackageNames.rpm,
    ]),
);

const INTERNAL_LINUX_INSTALL_DIR =
  /^(?:OpenKnowledge Internal(?: [0-9a-f]{16})?|openknowledge-internal-[0-9a-f]{16}(?:-desktop)?)$/;

function isOfficialLinuxInstallDir(dir: string | undefined): boolean {
  if (dir === undefined) return false;
  return NON_OSS_LINUX_INSTALL_DIRS.has(dir) || INTERNAL_LINUX_INSTALL_DIR.test(dir);
}

function hasPackagedOssWrapperLayout(recorded: string, platform: NodeJS.Platform): boolean {
  const path = pathApiForPlatform(platform);
  const layout =
    platform === 'darwin'
      ? [
          `${DESKTOP_PRODUCTS.oss.productName}.app`,
          'Contents',
          'Resources',
          'cli',
          'bin',
          ossWrapperFileName(platform),
        ]
      : ['resources', 'cli', 'bin', ossWrapperFileName(platform)];
  const parts = recorded.split(path.sep);
  if (
    path.normalize(recorded) !== recorded ||
    parts.length <= layout.length ||
    !layout.every((part, index) => parts[parts.length - layout.length + index] === part)
  ) {
    return false;
  }
  if (platform === 'linux' && isOfficialLinuxInstallDir(parts[parts.length - layout.length - 1])) {
    return false;
  }
  return true;
}

function recordedWrapperIsGone(recorded: string): boolean {
  try {
    statSync(recorded);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function ossLauncher(
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } | null {
  const wrapper = ossWrapper(platform);
  return wrapper === null ? null : ossLauncherFor(wrapper, platform);
}

function ossLauncherFor(
  wrapper: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  return platform === 'win32'
    ? {
        command: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `& ${psQuoteArg(wrapper)} mcp; exit $LASTEXITCODE`,
        ],
      }
    : { command: wrapper, args: ['mcp'] };
}

function isOssEntry(entry: Record<string, unknown>): boolean {
  const launcher = ossLauncher();
  if (launcher === null) return false;
  if (Array.isArray(entry.command)) {
    const argv = [launcher.command, ...launcher.args];
    return (
      entry.type === 'local' &&
      entry.enabled === true &&
      Object.keys(entry).length === 3 &&
      entry.command.length === argv.length &&
      entry.command.every((token, index) => token === argv[index])
    );
  }
  return matchesCanonicalExactly(entry, launcher);
}

function isOssEntryOfMissingWrapper(entry: Record<string, unknown>): boolean {
  const platform = process.platform;
  if (ossWrapper(platform) === null) return false;
  const launcher = Array.isArray(entry.command)
    ? entry.type === 'local' && entry.enabled === true && Object.keys(entry).length === 3
      ? { command: entry.command[0], args: entry.command.slice(1) }
      : null
    : entry;
  if (launcher === null) return false;
  const recorded = recordedOssWrapper(launcher, platform);
  return (
    recorded !== null &&
    pathApiForPlatform(platform).isAbsolute(recorded) &&
    hasPackagedOssWrapperLayout(recorded, platform) &&
    matchesCanonicalExactly(launcher, ossLauncherFor(recorded, platform)) &&
    recordedWrapperIsGone(recorded)
  );
}

function recordedOssWrapper(
  launcher: Record<string, unknown>,
  platform: NodeJS.Platform,
): string | null {
  if (platform !== 'win32') return typeof launcher.command === 'string' ? launcher.command : null;
  const script = Array.isArray(launcher.args) ? launcher.args[3] : undefined;
  const literal =
    typeof script === 'string' ? /^& '(.*)' mcp; exit \$LASTEXITCODE$/s.exec(script)?.[1] : null;
  return typeof literal === 'string' ? literal.replace(/(['‘’‚‛])\1/g, '$1') : null;
}

function managedLauncher(options: McpInstallOptions) {
  const platform = options.platformName ?? process.platform;
  const oss = ossLauncher(platform);
  if (oss !== null) return oss;
  const channel = launcherChannel();
  return platform === 'win32'
    ? {
        command: 'powershell',
        args: ['-NoProfile', '-NonInteractive', '-Command', buildWinChain(channel)],
      }
    : { command: '/bin/sh', args: ['-l', '-c', buildUnixChain(channel)] };
}

export function buildManagedServerEntry(options: McpInstallOptions = {}): Record<string, unknown> {
  return managedLauncher(options);
}

function buildOpenCodeEntry(options: McpInstallOptions = {}): Record<string, unknown> {
  const { command, args } = managedLauncher(options);
  return { type: 'local', enabled: true, command: [command, ...args] };
}

export function isOwnManagedEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || isDevChannel()) return false;
  const e = entry as Record<string, unknown>;
  if (resolveDesktopProductName() === 'oss') return isOssEntry(e);
  return (
    matchesCanonicalExactly(
      e,
      buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }),
    ) ||
    matchesCanonicalExactly(
      e,
      buildManagedServerEntry({ mode: 'published', platformName: 'win32' }),
    )
  );
}

export function isReclaimableOwnEntry(entry: unknown): boolean {
  if (isOwnManagedEntry(entry)) return true;
  if (typeof entry !== 'object' || entry === null || isDevChannel()) return false;
  return (
    resolveDesktopProductName() === 'oss' &&
    isOssEntryOfMissingWrapper(entry as Record<string, unknown>)
  );
}

function matchesCanonicalExactly(
  e: Record<string, unknown>,
  canonical: Record<string, unknown>,
): boolean {
  if (Object.keys(e).length !== Object.keys(canonical).length) return false;
  return commandArgsMatchCanonical(e, canonical);
}

function commandArgsMatchCanonical(
  e: Record<string, unknown>,
  canonical: Record<string, unknown>,
): boolean {
  if (e.command !== canonical.command) return false;
  const canonicalArgs = canonical.args;
  if (!Array.isArray(canonicalArgs) || !Array.isArray(e.args)) return false;
  if (e.args.length !== canonicalArgs.length) return false;
  return e.args.every((v, i) => v === canonicalArgs[i]);
}

function chainArgvRunsOwnManagedServer(argv: unknown[], interpreter: string): boolean {
  const bodyIsOk = (body: unknown): boolean => scriptBodyOpensWithMarker(body);
  if (interpreter === '/bin/sh') {
    return argv[0] === '-l' && argv[1] === '-c' && bodyIsOk(argv[2]);
  }
  if (interpreter === 'powershell') {
    return (
      argv[0] === '-NoProfile' &&
      argv[1] === '-NonInteractive' &&
      argv[2] === '-Command' &&
      bodyIsOk(argv[3])
    );
  }
  return false;
}

export function writerReplacesForeignEntry(target: Pick<EditorMcpTarget, 'format'>): boolean {
  if (resolveDesktopProductName() === 'oss') return false;
  if (target.format === 'toml') return getTomlConfigEngine().backend === 'native';
  return target.format === 'json' || target.format === 'yaml';
}

function launchArgv(entry: Record<string, unknown>): unknown[] {
  if (Array.isArray(entry.command)) return entry.command;
  return [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
}

function scriptBodyOpensWith(value: unknown, sentinel: string): boolean {
  return typeof value === 'string' && value.trimStart().startsWith(sentinel);
}

function scriptBodyOpensWithMarker(value: unknown): boolean {
  return scriptBodyOpensWith(value, OK_MCP_CHAIN_MARKER);
}

function isPinnedV0PackageSpec(value: string): boolean {
  const prefix = `${PRE_RENAME_NPM_PACKAGE}@`;
  if (!value.startsWith(prefix)) return false;
  const spec = value.slice(prefix.length).trim();
  if (spec.includes('||')) return false;
  return (
    /^(?:[~^=]\s*)?v?0(?:\.(?:\d+|x|\*))*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(spec) ||
    /^>=\s*v?0(?:\.\d+)*\s+<\s*v?1(?:\.0)*$/u.test(spec)
  );
}

function isOwnPackageSpec(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    !isPinnedV0PackageSpec(value) &&
    NPM_PACKAGES.some((name) => value === name || value.startsWith(`${name}@`))
  );
}

export function entryCarriesOwnChain(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const argv = launchArgv(entry as Record<string, unknown>);
  const scriptFlag = argv.findIndex((token) => token === '-c' || token === '-Command');
  if (scriptFlag >= 0 && scriptBodyOpensWithMarker(argv[scriptFlag + 1])) return true;
  return argv.some(isOwnPackageSpec);
}

const OK_EXECUTABLES: ReadonlySet<string> = new Set([
  'ok',
  'ok.sh',
  'ok.cmd',
  ...Object.values(DESKTOP_PRODUCTS).flatMap((product) =>
    [product.cliCommandName, ...product.retiredCliCommandNames].flatMap((name) => [
      name,
      `${name}.cmd`,
    ]),
  ),
]);

export function entryLaunchesOk(entry: unknown): boolean {
  if (resolveDesktopProductName() === 'oss') return isOwnManagedEntry(entry);
  if (typeof entry !== 'object' || entry === null) return false;
  const argv = launchArgv(entry as Record<string, unknown>);
  if (argv.some((token) => typeof token === 'string' && isPinnedV0PackageSpec(token))) return false;
  if (entryCarriesOwnChain(entry)) return true;
  return argv.some(
    (token, index) =>
      typeof token === 'string' &&
      OK_EXECUTABLES.has(token.split(/[\\/]/).at(-1) ?? '') &&
      argv[index + 1] === 'mcp',
  );
}

export function isOwnDevEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const argv = launchArgv(entry as Record<string, unknown>);
  if (argv[0] !== DEV_MCP_SERVER_COMMAND || argv[2] !== 'mcp') return false;
  try {
    return argv[1] === resolveDevCliDistPath();
  } catch {
    return false;
  }
}

const STANDARD_MANAGED_ENTRY_KEYS = ['command', 'args', 'env'] as const;
const OPENCODE_MANAGED_ENTRY_KEYS = ['type', 'command', 'environment'] as const;

export function managedEntryKeys(entry: Record<string, unknown>): readonly string[] {
  return entry.type === 'local' && Array.isArray(entry.command)
    ? OPENCODE_MANAGED_ENTRY_KEYS
    : STANDARD_MANAGED_ENTRY_KEYS;
}

type ManagedEntry = ReturnType<NonNullable<EditorMcpTarget['buildEntry']>>;

const ENV_ENTRY_KEYS: ReadonlySet<string> = new Set(['env', 'environment']);
const OK_GENERATED_ENV_KEYS: ReadonlySet<string> = new Set(Object.keys(DEV_MCP_ENV));

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function managedEntryValue(
  key: string,
  existing: object | null | undefined,
  canonical: ManagedEntry,
): unknown {
  const next = canonical[key];
  if (!ENV_ENTRY_KEYS.has(key)) return next;
  const current = isPlainRecord(existing) ? existing[key] : undefined;
  if (!isPlainRecord(current)) return next;
  const kept = Object.fromEntries(
    Object.entries(current).filter(([name]) => !OK_GENERATED_ENV_KEYS.has(name)),
  );
  const merged = isPlainRecord(next) ? { ...kept, ...next } : kept;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function droppedManagedKeys(
  existing: object | null | undefined,
  canonical: ManagedEntry | null,
): readonly string[] {
  if (canonical === null || typeof existing !== 'object' || existing === null) return [];
  const e = existing as Record<string, unknown>;
  return managedEntryKeys(canonical).filter(
    (key) =>
      canonical[key] === undefined &&
      e[key] !== undefined &&
      !sameValue(managedEntryValue(key, existing, canonical), e[key]),
  );
}

export function canonicalEntryFor(target: EditorMcpTarget, cwd: string): ManagedEntry | null {
  if (target.format === 'file' || isDevChannel()) return null;
  if (resolveDesktopProductName() === 'oss' && ossWrapper() === null) return null;
  return target.buildEntry(cwd, {});
}

export function entryCarriesDroppedManagedKey(
  existing: object | null | undefined,
  canonical: ManagedEntry,
): boolean {
  return droppedManagedKeys(existing, canonical).length > 0;
}

export function entryRunsOwnManagedServer(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  if (e.enabled === false) return false;
  if (typeof e.command !== 'string' || !Array.isArray(e.args)) return false;
  if (resolveDesktopProductName() === 'oss') return isOssEntry(e);
  return chainArgvRunsOwnManagedServer(e.args, e.command);
}

export function openCodeEntryRunsOwnManagedServer(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  if (e.type !== 'local' || e.enabled === false) return false;
  if (!Array.isArray(e.command)) return false;
  if (resolveDesktopProductName() === 'oss') return isOssEntry(e);
  const [interpreter, ...argv] = e.command;
  return typeof interpreter === 'string' && chainArgvRunsOwnManagedServer(argv, interpreter);
}

export interface AppSupportOptions {
  home?: string;
  platformName?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function pathApiForPlatform(platformName: NodeJS.Platform) {
  return platformName === 'win32' ? win32 : posix;
}

export function resolveAppSupportPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const pathApi = pathApiForPlatform(platformName);

  if (platformName === 'darwin') {
    return pathApi.join(home, 'Library', 'Application Support');
  }

  if (platformName === 'win32') {
    return env.APPDATA || pathApi.join(home, 'AppData', 'Roaming');
  }

  return env.XDG_CONFIG_HOME || pathApi.join(home, '.config');
}

export function resolveClaudeCodeConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  return pathApiForPlatform(platformName).join(home, '.claude.json');
}

export function resolveClaudeDesktopConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;

  if (platformName === 'darwin') {
    return posix.join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude_desktop_config.json',
    );
  }

  if (platformName === 'win32') {
    const appData = env.APPDATA ?? win32.join(home, 'AppData', 'Roaming');
    return win32.join(appData, 'Claude', 'claude_desktop_config.json');
  }

  throw new Error(`Claude Desktop is not available on ${platformName}. Supported: macOS, Windows.`);
}

export function resolveCursorConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  return pathApiForPlatform(platformName).join(home, '.cursor', 'mcp.json');
}

function resolveCodexHomePath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  return env.CODEX_HOME ?? pathApiForPlatform(platformName).join(home, '.codex');
}

export function resolveCodexConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  return pathApiForPlatform(platformName).join(resolveCodexHomePath(options), 'config.toml');
}

export function resolveCopilotConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const copilotHome = env.COPILOT_HOME ?? pathApiForPlatform(platformName).join(home, '.copilot');
  return pathApiForPlatform(platformName).join(copilotHome, 'mcp-config.json');
}

function resolveOpenCodeConfigDir(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const pathApi = pathApiForPlatform(platformName);
  if (platformName === 'win32') {
    const appData = env.APPDATA ?? pathApi.join(home, 'AppData', 'Roaming');
    return pathApi.join(appData, 'opencode');
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME ?? pathApi.join(home, '.config');
  return pathApi.join(xdgConfigHome, 'opencode');
}

export function resolveOpenCodeConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  return pathApiForPlatform(platformName).join(resolveOpenCodeConfigDir(options), 'opencode.json');
}

export function resolveOpenClawConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  return pathApiForPlatform(platformName).join(home, '.openclaw', 'openclaw.json');
}

export function resolveHermesConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  return pathApiForPlatform(platformName).join(home, '.hermes', 'config.yaml');
}

export function resolvePiAgentDirPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  return env.PI_CODING_AGENT_DIR ?? pathApiForPlatform(platformName).join(home, '.pi', 'agent');
}

export function resolveAntigravityConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  return pathApiForPlatform(platformName).join(home, '.gemini', 'config', 'mcp_config.json');
}

interface LmStudioCandidate {
  readonly file: string;
  readonly dir: string;
}

function lmStudioConfigCandidates(
  home: string,
  platformName: NodeJS.Platform,
): [LmStudioCandidate, LmStudioCandidate] {
  const pathApi = pathApiForPlatform(platformName);
  return [
    { file: pathApi.join(home, '.lmstudio', 'mcp.json'), dir: pathApi.join(home, '.lmstudio') },
    {
      file: pathApi.join(home, '.cache', 'lm-studio', 'mcp.json'),
      dir: pathApi.join(home, '.cache', 'lm-studio'),
    },
  ];
}

function isNonEmptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export function resolveLmStudioConfigPath(options: AppSupportOptions = {}): string {
  const platformName = options.platformName ?? process.platform;
  const home = options.home ?? homedir();
  const [documented, cache] = lmStudioConfigCandidates(home, platformName);
  const existingFile = [documented, cache].find((c) => existsSync(c.file));
  if (existingFile) return existingFile.file;
  if (isNonEmptyDir(cache.dir)) return cache.file;
  return documented.file;
}

interface EditorMcpTargetBase {
  id: EditorId;
  label: string;
  configPath: (cwd: string, home?: string) => string;
  topLevelKey: 'mcpServers' | 'servers' | 'mcp_servers' | 'mcp';
  serverMapSubKey?: string;
  offerOnlyWhenDetected?: boolean;
  serverName: (cwd: string) => string;
  scope: 'project' | 'global';
  detectPath?: (cwd: string, home?: string) => string;
  projectConfigPath?: (cwd: string) => string;
}

interface ManagedFileEditorTarget extends EditorMcpTargetBase {
  format: 'file';
  projectConfigPath: (cwd: string) => string;
  buildEntry?: undefined;
}

interface EntryEditorTarget extends EditorMcpTargetBase {
  format: 'json' | 'toml' | 'yaml';
  buildEntry: (cwd: string, options?: McpInstallOptions) => Record<string, unknown>;
}

export type EditorMcpTarget = ManagedFileEditorTarget | EntryEditorTarget;

export function editorEntryLocator(target: EditorMcpTarget): string {
  const server = target.serverName('');
  return target.format === 'toml'
    ? `[${target.topLevelKey}.${server}]`
    : [target.topLevelKey, target.serverMapSubKey, server].filter(Boolean).join('.');
}

export function editorConfigPathDisplay(target: EditorMcpTarget, home: string): string | null {
  let abs: string;
  try {
    abs = target.configPath('', home);
  } catch {
    return null;
  }
  const inHome = abs.startsWith(`${home}/`) || abs.startsWith(`${home}${sep}`);
  return inHome
    ? `~/${abs
        .slice(home.length + 1)
        .split(sep)
        .join('/')}`
    : abs;
}

export const EDITOR_TARGETS: Record<EditorId, EditorMcpTarget> & { pi: ManagedFileEditorTarget } = {
  claude: {
    id: 'claude',
    label: EDITOR_LABELS.claude,
    configPath: (_cwd, home) => resolveClaudeCodeConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => join(home ?? homedir(), '.claude'),
    projectConfigPath: (cwd) => join(cwd, '.mcp.json'),
  },
  'claude-desktop': {
    id: 'claude-desktop',
    label: EDITOR_LABELS['claude-desktop'],
    configPath: (_cwd, home) => resolveClaudeDesktopConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveClaudeDesktopConfigPath({ home })),
  },
  cursor: {
    id: 'cursor',
    label: EDITOR_LABELS.cursor,
    configPath: (_cwd, home) => resolveCursorConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveCursorConfigPath({ home })),
    projectConfigPath: (cwd) => join(cwd, '.cursor', 'mcp.json'),
  },
  codex: {
    id: 'codex',
    label: EDITOR_LABELS.codex,
    configPath: (_cwd, home) => resolveCodexConfigPath({ home }),
    format: 'toml',
    topLevelKey: 'mcp_servers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveCodexConfigPath({ home })),
    projectConfigPath: (cwd) => join(cwd, '.codex', 'config.toml'),
  },
  copilot: {
    id: 'copilot',
    label: EDITOR_LABELS.copilot,
    configPath: (_cwd, home) => resolveCopilotConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveCopilotConfigPath({ home })),
  },
  opencode: {
    id: 'opencode',
    label: EDITOR_LABELS.opencode,
    configPath: (_cwd, home) => resolveOpenCodeConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcp',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildOpenCodeEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveOpenCodeConfigPath({ home })),
    projectConfigPath: (cwd) => join(cwd, 'opencode.json'),
  },
  openclaw: {
    id: 'openclaw',
    label: EDITOR_LABELS.openclaw,
    configPath: (_cwd, home) => resolveOpenClawConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcp',
    serverMapSubKey: 'servers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => join(home ?? homedir(), '.openclaw'),
    offerOnlyWhenDetected: true,
  },
  pi: {
    id: 'pi',
    label: EDITOR_LABELS.pi,
    configPath: () => {
      throw new Error(
        `Pi has no user-global MCP config; OpenKnowledge's integration is the brain-scoped bridge extension at ${piExtensionProjectPath(currentDesktopProduct())}.`,
      );
    },
    format: 'file',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    scope: 'project',
    detectPath: (_cwd, home) => resolvePiAgentDirPath({ home }),
    projectConfigPath: (cwd) => join(cwd, piExtensionProjectPath(currentDesktopProduct())),
  },
  antigravity: {
    id: 'antigravity',
    label: EDITOR_LABELS.antigravity,
    configPath: (_cwd, home) => resolveAntigravityConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => join(home ?? homedir(), '.gemini'),
    offerOnlyWhenDetected: true,
  },
  'lm-studio': {
    id: 'lm-studio',
    label: EDITOR_LABELS['lm-studio'],
    configPath: (_cwd, home) => resolveLmStudioConfigPath({ home }),
    format: 'json',
    topLevelKey: 'mcpServers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => dirname(resolveLmStudioConfigPath({ home })),
    offerOnlyWhenDetected: true,
  },
  hermes: {
    id: 'hermes',
    label: EDITOR_LABELS.hermes,
    configPath: (_cwd, home) => resolveHermesConfigPath({ home }),
    format: 'yaml',
    topLevelKey: 'mcp_servers',
    serverName: () => currentMcpServerName(),
    buildEntry: (_cwd, options) => buildManagedServerEntry(options),
    scope: 'global',
    detectPath: (_cwd, home) => join(home ?? homedir(), '.hermes'),
    offerOnlyWhenDetected: true,
  },
};

const PI_USER_MCP_TARGET: EntryEditorTarget = {
  id: 'pi',
  label: EDITOR_LABELS.pi,
  configPath: (_cwd, home) => join(resolvePiAgentDirPath({ home }), 'mcp.json'),
  format: 'json',
  topLevelKey: 'mcpServers',
  serverName: () => currentMcpServerName(),
  buildEntry: (_cwd, options) => buildManagedServerEntry(options),
  scope: 'global',
  detectPath: (_cwd, home) => resolvePiAgentDirPath({ home }),
};

export function userMcpTarget(id: EditorId): EditorMcpTarget {
  return id === 'pi' ? PI_USER_MCP_TARGET : EDITOR_TARGETS[id];
}

export function resolveEditorTargets(ids: EditorId[]): EditorMcpTarget[] {
  const unknown = ids.filter((id) => !Object.hasOwn(EDITOR_TARGETS, id));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown editor(s): ${unknown.join(', ')}. Valid options: ${ALL_EDITOR_IDS.join(', ')}`,
    );
  }
  return ids.map((id) => EDITOR_TARGETS[id]);
}
