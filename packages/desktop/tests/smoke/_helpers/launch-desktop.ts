import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import type { _electron as electron } from '@playwright/test';
import {
  CREDENTIAL_SEED_ENV,
  cloudOriginForLaunch,
  credentialSeedForLaunch,
  type DesktopTarget,
  resolveDesktopTarget,
  UNPACKAGED_APP_FOLDER,
  UNREACHABLE_UPDATE_FEED,
} from './desktop-target.ts';
import { readinessGiveUpBoundMs } from './launch-readiness';
import { mcpStatusMarkerPath, seedMcpConsentComplete } from './mcp-consent';
import { homeEnv } from './platform-gate';

export {
  DESKTOP_ROOT,
  type DesktopLaunchMode,
  type DesktopTarget,
  defaultLocalPackagedApp,
  executableForAppBundle,
  NOBODY_SIGNED_IN_SEED,
  PACKAGED_APP_ENV,
  type ResolveDesktopTargetOptions,
  resolveDesktopTarget,
  UNPACKAGED_APP_FOLDER,
  UNPACKAGED_MAIN_ENTRY,
  UNREACHABLE_CLOUD_ORIGIN,
  UNREACHABLE_UPDATE_FEED,
  windowsPackagedExecutable,
} from './desktop-target.ts';

type ElectronLaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>;
export type SmokeLaunchEnv = NonNullable<ElectronLaunchOptions['env']>;

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));

type McpConsentMarker = 'seeded' | 'spec-owned';

interface LaunchHomeSetup {
  target: DesktopTarget;
  mcpConsentMarker: McpConsentMarker;
  platform: NodeJS.Platform;
  localHostSandbox: boolean;
  toolHomeOverrides: Record<string, string>;
}

const launchHomeSetups = new WeakMap<object, LaunchHomeSetup>();

export interface DesktopLaunchOptionsInput {
  target?: DesktopTarget;
  args?: string[];
  env?: SmokeLaunchEnv;
  timeout?: number;
  mcpConsentMarker?: McpConsentMarker;
  localHostSandbox?: boolean;
  platform?: NodeJS.Platform;
}

export interface DesktopLaunchOptions {
  args: string[];
  timeout: number;
  executablePath?: string;
  env?: SmokeLaunchEnv;
}

export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;

export const SETUP_BEFORE_FIRST_READINESS_WAIT_MS = 0;

export const ONE_LAUNCH_AND_ITS_READINESS_VERDICT_MS =
  DEFAULT_LAUNCH_TIMEOUT_MS +
  readinessGiveUpBoundMs({ path: 'fork' }) +
  SETUP_BEFORE_FIRST_READINESS_WAIT_MS;

function launchArmsMcpWiring(target: DesktopTarget, env: NodeJS.ProcessEnv): boolean {
  return target.mode === 'packaged' || env.OK_M6B_FORCE === '1';
}

function launchHome(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const home = platform === 'win32' ? (env.USERPROFILE ?? env.HOME) : env.HOME;
  if (!home || !existsSync(home) || resolve(home) === resolve(homedir())) return undefined;
  return home;
}

const WINDOWS_PROFILE_APP_DATA = [join('AppData', 'Roaming'), join('AppData', 'Local')];

function addWindowsProfileFolders(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  if (platform !== 'win32') return;
  const home = launchHome(env, platform);
  if (home === undefined) return;
  for (const dir of WINDOWS_PROFILE_APP_DATA) mkdirSync(join(home, dir), { recursive: true });
}

const LINUX_PROFILE_FOLDERS = {
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: join('.local', 'share'),
  XDG_CACHE_HOME: '.cache',
};

function linuxProfileEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Record<string, string> {
  if (platform !== 'linux') return {};
  const home = launchHome(env, platform);
  if (home === undefined) return {};
  return Object.fromEntries(
    Object.entries(LINUX_PROFILE_FOLDERS).map(([name, dir]) => [name, join(home, dir)]),
  );
}

const TOOL_HOME_FOLDERS: Record<string, string> = {
  CODEX_HOME: '.codex',
  COPILOT_HOME: '.copilot',
  PI_CODING_AGENT_DIR: join('.pi', 'agent'),
};

function toolHomeFolders(platform: NodeJS.Platform): Record<string, string> {
  return platform === 'linux'
    ? TOOL_HOME_FOLDERS
    : { ...TOOL_HOME_FOLDERS, XDG_CONFIG_HOME: LINUX_PROFILE_FOLDERS.XDG_CONFIG_HOME };
}

function toolHomeOverrides(
  specEnv: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(toolHomeFolders(platform)).flatMap((name) => {
      const value = specEnv?.[name];
      return value === undefined || value === process.env[name] ? [] : [[name, value]];
    }),
  );
}

function toolHomeEnv(env: NodeJS.ProcessEnv, setup: LaunchHomeSetup): Record<string, string> {
  const home = launchHome(env, setup.platform);
  if (home === undefined) return {};
  return {
    ...Object.fromEntries(
      Object.entries(toolHomeFolders(setup.platform)).map(([name, dir]) => [name, join(home, dir)]),
    ),
    ...setup.toolHomeOverrides,
  };
}

export const SANDBOX_STATE_DIR = 'state';

export function sandboxStateRoot(home: string): string {
  return join(home, SANDBOX_STATE_DIR);
}

export function localHostSandboxEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): SmokeLaunchEnv {
  const home = launchHome(env, platform);
  if (home === undefined) return {};
  writeFileSync(join(home, LOCAL_HOST_SANDBOX_MARKER), '');
  const stateRoot = sandboxStateRoot(home);
  mkdirSync(stateRoot, { recursive: true });
  return { [OK_TEST_STATE_ROOT_ENV]: stateRoot };
}

function seedMcpConsentForArmedLaunch(
  target: DesktopTarget,
  env: NodeJS.ProcessEnv,
  marker: McpConsentMarker,
  platform: NodeJS.Platform,
): void {
  if (marker === 'spec-owned' || !launchArmsMcpWiring(target, env)) return;
  const home = launchHome(env, platform);
  if (home === undefined || existsSync(mcpStatusMarkerPath(home, target, env))) return;
  seedMcpConsentComplete(home, target, env);
}

function prepareLaunchHome(env: NodeJS.ProcessEnv, setup: LaunchHomeSetup): SmokeLaunchEnv {
  const { target, mcpConsentMarker, platform, localHostSandbox } = setup;
  addWindowsProfileFolders(env, platform);
  const profileEnv = linuxProfileEnv(env, platform);
  seedMcpConsentForArmedLaunch(target, env, mcpConsentMarker, platform);
  const sandboxEnv = localHostSandbox ? localHostSandboxEnv(env, platform) : {};
  return { ...profileEnv, ...toolHomeEnv(env, setup), ...sandboxEnv };
}

export function desktopLaunchOptions(input: DesktopLaunchOptionsInput = {}): DesktopLaunchOptions {
  const target = input.target ?? resolveDesktopTarget();
  const extraArgs = input.args ?? [];
  const timeout = input.timeout ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const platform = input.platform ?? process.platform;
  const homeSetup: LaunchHomeSetup = {
    target,
    mcpConsentMarker: input.mcpConsentMarker ?? 'seeded',
    platform,
    localHostSandbox: input.localHostSandbox === true,
    toolHomeOverrides: toolHomeOverrides(input.env, platform),
  };
  const launchEnv: NodeJS.ProcessEnv = { ...process.env, ...input.env };
  const homeSetupEnv = prepareLaunchHome(launchEnv, homeSetup);
  const credentialSeed = credentialSeedForLaunch(launchEnv);
  const windowArgs =
    launchEnv.OK_DESKTOP_SMOKE_WINDOW_SIZE === '960x690'
      ? ['-r', join(HELPERS_DIR, 'smoke-window-size.cjs')]
      : [];

  const base: DesktopLaunchOptions =
    target.mode === 'packaged'
      ? { args: [...extraArgs], timeout, executablePath: target.targetPath }
      : { args: [...windowArgs, UNPACKAGED_APP_FOLDER, ...extraArgs], timeout };

  const options: DesktopLaunchOptions = {
    ...base,
    env: {
      ...(target.mode === 'packaged'
        ? { OPENKNOWLEDGE_UPDATER_FEED_URL: UNREACHABLE_UPDATE_FEED }
        : {}),
      ...process.env,
      ...input.env,
      ...homeSetupEnv,
      OK_CLOUD_ORIGIN: cloudOriginForLaunch(launchEnv),
      ...(credentialSeed === undefined ? {} : { [CREDENTIAL_SEED_ENV]: credentialSeed }),
      OPENKNOWLEDGE_LANG: 'en',
      OPENKNOWLEDGE_LOG_LEVEL: 'info',
      OK_DEV_PROTOCOL: '1',
    },
  };
  launchHomeSetups.set(options, homeSetup);
  return options;
}

export function desktopLaunchOptionsInHome(
  home: string,
  launchOptions: ElectronLaunchOptions,
): ElectronLaunchOptions {
  const env = Object.assign({}, process.env, launchOptions.env, homeEnv(home));
  const setup = launchHomeSetups.get(launchOptions);
  if (setup !== undefined) Object.assign(env, prepareLaunchHome(env, setup));
  return { ...launchOptions, env };
}
