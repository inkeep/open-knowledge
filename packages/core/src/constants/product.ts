import { cloudChecksAppVersion } from './app-version.ts';
import { CLI_NAME, RETIRED_CLI_NAME } from './cli-name.ts';
import {
  APP_DOWNLOAD_PAGE_URL,
  BETA_DOWNLOAD_PAGE_URL,
  BETA_RELEASES_PAGE_URL,
  CLOUD_APP_DOWNLOAD_URL,
} from './download-urls.ts';
import { ISOLATED_PROFILE } from './isolated-profile.ts';
import { OPENKNOWLEDGE_DIR, RETIRED_HYPHENATED_CONFIG_DIR } from './openknowledge-dir.ts';
import { DOCS_BASE_URL } from './origins.ts';

export { CLOUD_BASE_URL, INTAKE_BASE_URL, PRODUCTION_CLOUD_ORIGIN } from './origins.ts';
export { ISOLATED_PROFILE };

export const PACKAGED_DESKTOP_PRODUCT_NAMES = ['stable', 'beta', 'cloud'] as const;
export type PackagedDesktopProductName = (typeof PACKAGED_DESKTOP_PRODUCT_NAMES)[number];

export const INSTALLED_DESKTOP_PRODUCT_NAMES = [...PACKAGED_DESKTOP_PRODUCT_NAMES, 'oss'] as const;
export type InstalledDesktopProductName = (typeof INSTALLED_DESKTOP_PRODUCT_NAMES)[number];

export function otlpPushEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.OK_DESKTOP_DISABLE_OTLP !== '1' && env.OTEL_SDK_DISABLED === 'false';
}

export const DEV_CHANNEL = 'dev';
export type DesktopProductName = InstalledDesktopProductName | typeof DEV_CHANNEL;

function internalProduct(id: string) {
  const name = `openknowledge-internal-${id}` as const;
  return {
    appId: `com.inkeep.open-knowledge.internal.${id}`,
    productName: `OpenKnowledge Internal ${id}`,
    packageName: `${name}-desktop`,
    linuxExecutableName: name,
    protocolScheme: name,
    linuxPackageNames: { deb: name, rpm: name },
    retiredLinuxPackageNames: { deb: [], rpm: [] },
    cliCommandName: name,
    retiredCliCommandNames: [],
    discoverySkillDirName: name,
    mcpServerName: name,
    retiredMcpServerNames: [],
    mcpChainTag: `-internal-${id}`,
    npmDistTag: null,
    userHomeDirName: `.${name}`,
    retiredUserHomeDirNames: [],
    keyringService: name,
    retiredKeyringServices: [],
    signInKeyringService: `${name}-signin`,
    retiredSignInKeyringServices: [],
    hostSignInKeyringService: `${name}-host`,
    gatewayPort: 25000 + (Number.parseInt(id.slice(0, 8), 16) % 20000),
    backgroundHost: true,
  } as const;
}

export const CHANNEL_PRODUCTS = {
  stable: {
    appId: 'com.inkeep.open-knowledge',
    productName: 'OpenKnowledge',
    packageName: '@inkeep/open-knowledge-desktop',
    linuxExecutableName: 'openknowledge',
    protocolScheme: 'openknowledge',
    linuxPackageNames: {
      deb: 'openknowledge',
      rpm: 'openknowledge',
    },
    retiredLinuxPackageNames: {
      deb: [],
      rpm: ['OpenKnowledge'],
    },
    cliCommandName: CLI_NAME,
    retiredCliCommandNames: ['ok', RETIRED_CLI_NAME],
    discoverySkillDirName: 'openknowledge',
    mcpServerName: 'openknowledge',
    retiredMcpServerNames: ['open-knowledge'],
    mcpChainTag: '',
    npmDistTag: 'latest',
    userHomeDirName: OPENKNOWLEDGE_DIR,
    retiredUserHomeDirNames: [RETIRED_HYPHENATED_CONFIG_DIR],
    keyringService: 'open-knowledge',
    retiredKeyringServices: [],
    signInKeyringService: 'open-knowledge-signin',
    retiredSignInKeyringServices: ['open-knowledge-host'],
    hostSignInKeyringService: 'openknowledge-host',
    gatewayPort: 24817,
    backgroundHost: true,
  },
  beta: {
    appId: 'com.inkeep.open-knowledge.beta',
    productName: 'OpenKnowledge Beta',
    packageName: 'openknowledge-beta-desktop',
    linuxExecutableName: 'openknowledge-beta',
    protocolScheme: 'openknowledge-beta',
    linuxPackageNames: {
      deb: 'openknowledge-beta',
      rpm: 'openknowledge-beta',
    },
    retiredLinuxPackageNames: {
      deb: ['openknowledge-beta-desktop'],
      rpm: ['openknowledge-beta-desktop'],
    },
    cliCommandName: `${CLI_NAME}-beta`,
    retiredCliCommandNames: ['ok-beta', `${RETIRED_CLI_NAME}-beta`],
    discoverySkillDirName: 'openknowledge',
    mcpServerName: 'openknowledge-beta',
    retiredMcpServerNames: ['open-knowledge-beta'],
    mcpChainTag: '-beta',
    npmDistTag: 'beta',
    userHomeDirName: `${OPENKNOWLEDGE_DIR}-beta`,
    retiredUserHomeDirNames: [`${RETIRED_HYPHENATED_CONFIG_DIR}-beta`],
    keyringService: 'open-knowledge-beta',
    retiredKeyringServices: [],
    signInKeyringService: 'open-knowledge-beta-signin',
    retiredSignInKeyringServices: ['open-knowledge-beta-host'],
    hostSignInKeyringService: 'openknowledge-beta-host',
    gatewayPort: 24818,
    backgroundHost: true,
  },
  cloud: {
    appId: 'com.inkeep.open-knowledge.cloud',
    productName: 'OpenKnowledge Cloud',
    packageName: 'openknowledge-cloud-desktop',
    linuxExecutableName: 'openknowledge-cloud',
    protocolScheme: 'openknowledge-cloud',
    linuxPackageNames: {
      deb: 'openknowledge-cloud',
      rpm: 'openknowledge-cloud',
    },
    retiredLinuxPackageNames: {
      deb: ['openknowledge-cloud-desktop'],
      rpm: ['openknowledge-cloud-desktop'],
    },
    cliCommandName: `${CLI_NAME}-cloud`,
    retiredCliCommandNames: ['ok-cloud', `${RETIRED_CLI_NAME}-cloud`],
    discoverySkillDirName: 'openknowledge',
    mcpServerName: 'openknowledge-cloud',
    retiredMcpServerNames: ['open-knowledge-cloud'],
    mcpChainTag: '-cloud',
    npmDistTag: null,
    userHomeDirName: `${OPENKNOWLEDGE_DIR}-cloud`,
    retiredUserHomeDirNames: [`${RETIRED_HYPHENATED_CONFIG_DIR}-cloud`],
    keyringService: 'open-knowledge-cloud',
    retiredKeyringServices: ['open-knowledge-cloud-cli'],
    signInKeyringService: 'open-knowledge-cloud-signin',
    retiredSignInKeyringServices: ['open-knowledge-cloud-app', 'open-knowledge-cloud-host'],
    hostSignInKeyringService: 'openknowledge-cloud-host',
    gatewayPort: 24819,
    backgroundHost: true,
  },
  oss: {
    name: 'oss',
    appId: 'com.openknowledge.oss',
    productName: 'OpenKnowledge-OSS',
    packageName: 'openknowledge-oss-desktop',
    linuxExecutableName: 'openknowledge-oss',
    protocolScheme: 'openknowledge-oss',
    linuxPackageNames: { deb: 'openknowledge-oss', rpm: 'openknowledge-oss' },
    retiredLinuxPackageNames: { deb: [], rpm: [] },
    cliCommandName: 'openknowledge-oss',
    retiredCliCommandNames: [],
    mcpServerName: 'openknowledge-oss',
    discoverySkillDirName: 'openknowledge-oss',
    retiredMcpServerNames: [],
    mcpChainTag: '-oss',
    npmDistTag: null,
    userHomeDirName: '.openknowledge-oss',
    retiredUserHomeDirNames: [],
    keyringService: 'openknowledge-oss',
    retiredKeyringServices: [],
    signInKeyringService: 'openknowledge-oss-signin',
    retiredSignInKeyringServices: [],
    hostSignInKeyringService: 'openknowledge-oss-host',
    gatewayPort: 24821,
    backgroundHost: true,
  },
  dev: {
    appId: 'com.inkeep.open-knowledge.dev',
    productName: 'OpenKnowledge Dev',
    packageName: 'openknowledge-dev-desktop',
    linuxExecutableName: 'openknowledge-dev',
    protocolScheme: 'openknowledge-dev',
    linuxPackageNames: {
      deb: 'openknowledge-dev',
      rpm: 'openknowledge-dev',
    },
    retiredLinuxPackageNames: {
      deb: [],
      rpm: [],
    },
    cliCommandName: `${CLI_NAME}-dev`,
    retiredCliCommandNames: [`${RETIRED_CLI_NAME}-dev`],
    discoverySkillDirName: 'openknowledge',
    mcpServerName: 'openknowledge-dev',
    retiredMcpServerNames: ['open-knowledge-dev'],
    mcpChainTag: '-dev',
    npmDistTag: 'latest',
    userHomeDirName: `${OPENKNOWLEDGE_DIR}-dev`,
    retiredUserHomeDirNames: [`${RETIRED_HYPHENATED_CONFIG_DIR}-dev`],
    keyringService: 'open-knowledge-dev',
    retiredKeyringServices: [],
    signInKeyringService: 'open-knowledge-dev-signin',
    retiredSignInKeyringServices: ['open-knowledge-dev-host'],
    hostSignInKeyringService: 'openknowledge-dev-host',
    gatewayPort: 24820,
    backgroundHost: true,
  },
} as const satisfies Record<DesktopProductName, object>;

export const DESKTOP_PRODUCTS = {
  ...CHANNEL_PRODUCTS,
  cloud: ISOLATED_PROFILE ? internalProduct(ISOLATED_PROFILE.id) : CHANNEL_PRODUCTS.cloud,
} as const;

export const PROTECTED_DESKTOP_PRODUCTS = [
  ...Object.values(CHANNEL_PRODUCTS),
  ...(ISOLATED_PROFILE ? [DESKTOP_PRODUCTS.cloud] : []),
] as const;

export function internalHomeId(name: string): string | undefined {
  return /^\.openknowledge-internal-([0-9a-f]{16})$/.exec(name)?.[1];
}

export type DesktopOwner = DesktopProductName | `internal-${string}`;

export function desktopOwner(
  channel: DesktopProductName = resolveDesktopProductName(),
): DesktopOwner {
  return ISOLATED_PROFILE && channel === 'cloud' ? `internal-${ISOLATED_PROFILE.id}` : channel;
}

export function ownerProduct(owner: DesktopOwner): DesktopProduct {
  if (isDesktopProductName(owner)) return CHANNEL_PRODUCTS[owner];
  return internalProduct(owner.slice('internal-'.length));
}

export const APPLE_TEAM_ID = '6NZGSG335T';

export const CLOUD_DESKTOP = {
  productName: DESKTOP_PRODUCTS.cloud.productName,
  protocolScheme: DESKTOP_PRODUCTS.cloud.protocolScheme,
} as const;

export const AGENT_SIGN_IN_HOST = 'agents-sign-in';

export function agentSignInUrl(protocolScheme: string): string {
  return `${protocolScheme}://${AGENT_SIGN_IN_HOST}`;
}

export const APP_REVEAL_HOST = 'reveal';

export function appRevealUrl(protocolScheme: string): string {
  return `${protocolScheme}://${APP_REVEAL_HOST}`;
}

export type DesktopProduct = (typeof DESKTOP_PRODUCTS)[DesktopProductName];

export function desktopWindowsExecutableName(product: DesktopProduct): string {
  return `${product.productName}.exe`;
}

export function desktopWindowsInstallDirNames(product: DesktopProduct): readonly string[] {
  return [product.packageName.replaceAll('/', ''), product.productName];
}

export function desktopLinuxAutostartFileName(product: {
  readonly linuxExecutableName: string;
}): string {
  return `${product.linuxExecutableName}-background.desktop`;
}

export const PRODUCT_NAME = DESKTOP_PRODUCTS.stable.productName;

export const OK_CHANNEL_ENV = 'OPENKNOWLEDGE_CHANNEL';

function channelOverride(env: Record<string, string | undefined>): string | undefined {
  return env[OK_CHANNEL_ENV]?.trim().toLowerCase() || undefined;
}

export function isDevChannel(
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
  execPath: string = globalThis.process?.execPath ?? '',
): boolean {
  if (packagedDesktopProductForExecutable(execPath) !== null) return false;
  return channelOverride(env) === DEV_CHANNEL;
}

export function defaultToDevChannel(env: Record<string, string | undefined>): void {
  if (channelOverride(env) === undefined) env[OK_CHANNEL_ENV] = DEV_CHANNEL;
}

function isDesktopProductName(value: string): value is DesktopProductName {
  return Object.hasOwn(DESKTOP_PRODUCTS, value);
}

export function desktopChannelLabel(channel: string): string {
  if (channel === 'stable') return `${PRODUCT_NAME} (Stable)`;
  if (channel === 'cloud') return CHANNEL_PRODUCTS.cloud.productName;
  if (/^internal-[0-9a-f]{16}$/.test(channel))
    return internalProduct(channel.slice('internal-'.length)).productName;
  return isDesktopProductName(channel)
    ? DESKTOP_PRODUCTS[channel].productName
    : `${PRODUCT_NAME} (${channel})`;
}

function executableBaseName(execPath: string): string {
  return (execPath.split(/[\\/]/).pop() ?? '').replace(/\.exe$/i, '');
}

const PACKAGED_PRODUCTS_LONGEST_NAME_FIRST = [...INSTALLED_DESKTOP_PRODUCT_NAMES].sort(
  (a, b) => DESKTOP_PRODUCTS[b].productName.length - DESKTOP_PRODUCTS[a].productName.length,
);

export function packagedDesktopProductForExecutable(
  execPath: string,
): InstalledDesktopProductName | null {
  const exe = executableBaseName(execPath);
  return (
    PACKAGED_PRODUCTS_LONGEST_NAME_FIRST.find((name) => {
      const product = DESKTOP_PRODUCTS[name];
      return (
        exe === product.linuxExecutableName ||
        exe === product.productName ||
        exe.startsWith(`${product.productName} `)
      );
    }) ?? null
  );
}

export function resolveDesktopProductName(
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
  execPath: string = globalThis.process?.execPath ?? '',
): DesktopProductName {
  if (ISOLATED_PROFILE) return 'cloud';
  const fromExecutable = packagedDesktopProductForExecutable(execPath);
  if (fromExecutable) return fromExecutable;
  const override = channelOverride(env);
  if (override === undefined) return 'stable';
  if (isDesktopProductName(override)) return override;
  throw new Error(
    `Unsupported ${OK_CHANNEL_ENV}=${JSON.stringify(override)}. Expected ${Object.keys(DESKTOP_PRODUCTS).join(' or ')}.`,
  );
}

export { cloudChecksAppVersion };

export function cloudCheckedReleaseVersion(
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
): string | undefined {
  const version = env.OK_RELEASE_VERSION?.trim();
  return version && cloudChecksAppVersion(version) ? version : undefined;
}

export function currentDesktopProduct(): DesktopProduct {
  return DESKTOP_PRODUCTS[resolveDesktopProductName()];
}

export function currentMcpServerName(): DesktopProduct['mcpServerName'] {
  return currentDesktopProduct().mcpServerName;
}

function locatorFileName(stem: 'brain' | 'project', channel: DesktopProductName): string {
  if (ISOLATED_PROFILE && channel === 'cloud')
    return `${stem}.internal-${ISOLATED_PROFILE.id}.json`;
  return channel === 'stable' ? `${stem}.json` : `${stem}.${channel}.json`;
}

export function brainLocatorFileName(
  channel: DesktopProductName = resolveDesktopProductName(),
): string {
  return locatorFileName('brain', channel);
}

export function brainLocatorFileNames(
  channel: DesktopProductName = resolveDesktopProductName(),
): readonly [string, string] {
  return [locatorFileName('brain', channel), locatorFileName('project', channel)];
}

export function currentCliCommandName(): DesktopProduct['cliCommandName'] {
  return currentDesktopProduct().cliCommandName;
}

export function currentSetUpCommand(): string {
  return `${currentCliCommandName()} brains create_local --op.source existing --op.folder .`;
}

export function currentSetUpRoutes(): string {
  return `open it in ${currentDesktopProduct().productName}, or run \`${currentSetUpCommand()}\` in it`;
}

export function desktopProductNameForCliCommand(
  command: string | null | undefined,
): DesktopProductName {
  for (const [name, product] of Object.entries(DESKTOP_PRODUCTS)) {
    if (product.cliCommandName === command && isDesktopProductName(name)) return name;
  }
  return 'stable';
}

export function desktopProductForCliCommand(command: string | null | undefined): DesktopProduct {
  return DESKTOP_PRODUCTS[desktopProductNameForCliCommand(command)];
}

type DesktopInstaller = PackagedDesktopProductName | 'dev' | 'legacy-beta';

const DOWNLOAD_PAGES: Readonly<Record<DesktopInstaller, (platform: string) => string>> = {
  stable: () => APP_DOWNLOAD_PAGE_URL,
  'legacy-beta': () => BETA_RELEASES_PAGE_URL,
  beta: (platform) => (platform === 'darwin' ? BETA_DOWNLOAD_PAGE_URL : BETA_RELEASES_PAGE_URL),
  cloud: () => CLOUD_APP_DOWNLOAD_URL,
  dev: () => APP_DOWNLOAD_PAGE_URL,
};

export function desktopDownloadUrl(installer: DesktopInstaller | 'oss', platform: string): string {
  if (installer === 'oss') throw new Error('Rebuild OpenKnowledge-OSS from source to update it.');
  if (ISOLATED_PROFILE) return DOCS_BASE_URL;
  return DOWNLOAD_PAGES[installer](platform);
}

export const CHECKOUT_CLI_COMMAND = 'node <checkout>/packages/cli/dist/cli.mjs';

export const DEV_FALLBACK_CLI_REFUSAL = `This dev build has no built CLI, so it will not start a project server through the installed OpenKnowledge (Stable) CLI. Run pnpm build in the checkout, then restart this dev build.`;

function isChannelKey(key: string): boolean {
  return key.toUpperCase() === OK_CHANNEL_ENV;
}

function carriesDevChannel(env: Readonly<Record<string, string | undefined>>): boolean {
  return Object.entries(env).some(
    ([key, value]) => isChannelKey(key) && value?.trim().toLowerCase() === DEV_CHANNEL,
  );
}

export function envWithoutDevChannel(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const dropChannel = carriesDevChannel(env);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || (dropChannel && isChannelKey(key))) continue;
    out[key] = value;
  }
  return out;
}

type EnvOverlay = Readonly<Record<string, string | undefined>>;

const STABLE_FALLBACK_REFUSED_COMMANDS: readonly (readonly string[])[] = [['start']];

export interface HostCliInvocation {
  readonly cliArgs: readonly string[];
  readonly cliEnv?: EnvOverlay | undefined;
}

export interface OkCliSpawn {
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
}

export interface OkCliRunnerInvocation {
  readonly cliArgs: readonly string[];
  readonly cliEnv: EnvOverlay;
}

export interface OkCliRefusal {
  readonly refused: string;
}

export interface ResolveOkCliCommandInput {
  readonly host?: HostCliInvocation | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export class OkCliCommand {
  readonly #argv: readonly [string, ...string[]];
  readonly #overlay: EnvOverlay;
  readonly #fallback: 'dev' | 'oss' | undefined;

  private constructor(
    argv: readonly [string, ...string[]],
    overlay: EnvOverlay,
    fallback: 'dev' | 'oss' | undefined,
  ) {
    this.#argv = argv;
    this.#overlay = overlay;
    this.#fallback = fallback;
  }

  static resolve(input: ResolveOkCliCommandInput = {}): OkCliCommand {
    const env = input.env ?? globalThis.process?.env ?? {};
    const [first, ...rest] = input.host?.cliArgs ?? [];
    const channel = resolveDesktopProductName(env);
    const released = (PACKAGED_DESKTOP_PRODUCT_NAMES as readonly DesktopProductName[]).includes(
      channel,
    );
    const hostCli = first !== undefined;
    const pinned = channel !== 'stable' && (hostCli || released);
    return new OkCliCommand(
      hostCli
        ? [first, ...rest]
        : [
            channel === 'oss' || ISOLATED_PROFILE
              ? DESKTOP_PRODUCTS[channel].cliCommandName
              : CLI_NAME,
          ],
      { ...input.host?.cliEnv, ...(pinned ? { [OK_CHANNEL_ENV]: channel } : {}) },
      !hostCli && (channel === DEV_CHANNEL || channel === 'oss') ? channel : undefined,
    );
  }

  refusalFor(trailingArgs: readonly string[]): string | undefined {
    if (this.#fallback === 'oss')
      return 'OpenKnowledge-OSS needs its bundled CLI. Rebuild OpenKnowledge-OSS from source and reopen it.';
    if (this.#fallback !== DEV_CHANNEL) return undefined;
    const refused = STABLE_FALLBACK_REFUSED_COMMANDS.some((prefix) =>
      prefix.every((part, index) => trailingArgs[index] === part),
    );
    return refused ? DEV_FALLBACK_CLI_REFUSAL : undefined;
  }

  runnerInvocation(trailingArgs: readonly string[]): OkCliRunnerInvocation | OkCliRefusal {
    const refused = this.refusalFor(trailingArgs);
    if (refused !== undefined) return { refused };
    return { cliArgs: [...this.#argv, ...trailingArgs], cliEnv: { ...this.#overlay } };
  }

  spawn(trailingArgs: readonly string[], baseEnv: EnvOverlay): OkCliSpawn | OkCliRefusal {
    const refused = this.refusalFor(trailingArgs);
    if (refused !== undefined) return { refused };
    const [command, ...args] = this.#argv;
    const env = envWithoutDevChannel(baseEnv);
    for (const [key, value] of Object.entries(this.#overlay)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return { command, args: [...args, ...trailingArgs], env };
  }

  stdioServer(trailingArgs: readonly string[]): OkCliSpawn {
    this.#assertNotRefused(trailingArgs);
    const [command, ...args] = this.#argv;
    return { command, args: [...args, ...trailingArgs], env: definedEntries(this.#overlay) };
  }

  shellCommand(trailingArgs: readonly string[], quote: (part: string) => string): string {
    this.#assertNotRefused(trailingArgs);
    const assignments = Object.entries(definedEntries(this.#overlay)).map(
      ([key, value]) => `${key}=${quote(value)}`,
    );
    return [...assignments, ...[...this.#argv, ...trailingArgs].map(quote)].join(' ');
  }

  #assertNotRefused(trailingArgs: readonly string[]): void {
    const refused = this.refusalFor(trailingArgs);
    if (refused !== undefined) throw new Error(refused);
  }
}

function definedEntries(overlay: EnvOverlay): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function userHomeDisplayPath(product: DesktopProduct, ...segments: string[]): string {
  return ['~', product.userHomeDirName, ...segments].join('/');
}
