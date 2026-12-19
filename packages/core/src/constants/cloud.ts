import { DEV_LOOPBACK_HOSTS } from '../cloud-brain-url.ts';
import { isStorageNameInScope, storageNameBase } from '../names/keys.ts';
import { type CloudAccountRef, parseCloudServer } from '../names/references.ts';
import { FRAGMENT_FORMAT_VERSION } from '../protocol-version.ts';
import type { EntitlementLimitName } from '../public-api/workspace-entitlement-state.ts';
import type { AdvertisedUploadLimits } from '../uploads/limits.ts';
import { parseAppVersion } from './app-version.ts';
import { CLI_NAME } from './cli-name.ts';
import {
  APP_DOWNLOAD_PAGE_URL,
  BETA_RELEASES_PAGE_URL,
  CLOUD_APP_DOWNLOAD_URL,
  PUBLIC_RELEASES_URL,
  releaseUrlFor,
} from './download-urls.ts';

export const CLOUD_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

export const ARCHIVE_MAX_TEXT_BYTES = 64 * 1024;

export const CLOUD_REQUEST_MAX_BYTES = 8 * 1024 * 1024;

export function documentSourceBytes(markdown: string): number {
  let bytes = markdown.length;
  for (let index = 0; index < markdown.length; index += 1) {
    const unit = markdown.charCodeAt(index);
    if (unit < 0x80) continue;
    if (unit < 0x800) {
      bytes += 1;
      continue;
    }
    const next = markdown.charCodeAt(index + 1);
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      bytes += 2;
      index += 1;
      continue;
    }
    bytes += 2;
  }
  return bytes;
}

export function documentSourceLimitDetail(bytes: number, limit: number): string {
  return `document source text is ${bytes} UTF-8 bytes, over the ${limit}-byte limit. Split the content into linked pages without losing text, or reduce it with the user's approval.`;
}

export function documentStateLimitDetail(limit: number): string {
  return `encoded document state exceeds the ${limit}-byte safety limit. Shortening source text or retrying may not reduce this state. Copy the current content to a new page, verify it and repair links before retiring the original; in-place state compaction is not supported.`;
}

export function documentOpenLimitDetail(limit: number): string {
  const size = limit % 1024 === 0 ? `${limit / 1024} KiB` : `${limit} bytes`;
  return `This page exceeds the ${size} open limit. Ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version.`;
}

export const CLOUD_CONSOLE_STORAGE_NAME = 'ok-cloud-console';

export const CLOUD_DIAGNOSTICS_EVENTS_STORAGE_NAME = 'ok-cloud-diagnostics';

export const CLOUD_DIAGNOSTICS_STORAGE_NAMES = [
  CLOUD_CONSOLE_STORAGE_NAME,
  CLOUD_DIAGNOSTICS_EVENTS_STORAGE_NAME,
] as const;

export const CLOUD_DIAGNOSTICS_FORGET_EVENT = 'openknowledge:cloud-diagnostics-forget';

export const OFFLINE_SHELL_CACHE_NAME = 'ok-offline-shell-v1';

export const ACCOUNT_BASES_REMOVED_AT_SIGN_OUT = {
  pendingBrains: 'pending-brains-v1',
  lastPlace: 'last-place-v1',
  lastOpen: 'last-open-v1',
  cache: 'cache-v1',
  offlineBootstrap: 'offline-bootstrap-v1',
  deviceBrainSettings: 'device-brain-settings',
} as const;

const BASES_REMOVED_AT_SIGN_OUT: ReadonlySet<string> = new Set(
  Object.values(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT),
);

export const APP_BASES_REMOVED_AT_SIGN_OUT = {
  offlineRoutes: 'ok-offline-routes-v1',
} as const;

const APP_NAMES_REMOVED_AT_SIGN_OUT: ReadonlySet<string> = new Set(
  Object.values(APP_BASES_REMOVED_AT_SIGN_OUT),
);

function removedAtSignOut(name: string, account: CloudAccountRef | undefined): boolean {
  if (APP_NAMES_REMOVED_AT_SIGN_OUT.has(name)) return true;
  if (account === undefined) return false;
  const base = storageNameBase(name);
  return (
    base !== undefined &&
    BASES_REMOVED_AT_SIGN_OUT.has(base) &&
    isStorageNameInScope(name, { per: 'account', account })
  );
}

function removeSignedOutNames(account: CloudAccountRef | undefined): number {
  let removed = 0;
  for (const area of ['localStorage', 'sessionStorage'] as const) {
    try {
      const store = globalThis[area];
      if (store === undefined) continue;
      for (const name of Array.from({ length: store.length }, (_, index) => store.key(index)))
        if (name !== null && removedAtSignOut(name, account)) {
          store.removeItem(name);
          removed++;
        }
    } catch (error) {
      console.warn(`[sign-out] ${area} could not be cleared`, error);
    }
  }
  return removed;
}

export async function clearSignedOutAccount(account: CloudAccountRef | undefined): Promise<number> {
  const removed = removeSignedOutNames(account);
  try {
    const offline = globalThis.caches;
    if (offline !== undefined) await offline.delete(OFFLINE_SHELL_CACHE_NAME);
  } catch (error) {
    console.warn('[sign-out] the offline copies could not be cleared', error);
  }
  return removed;
}

export function clearSignedOutAccountAt(
  origin: string,
  accountId: string | undefined,
): Promise<number> {
  const server = parseCloudServer(origin);
  return clearSignedOutAccount(
    server === undefined || accountId === undefined ? undefined : { server, accountId },
  );
}

export const CLOUD_RELEASE_PATH = '/.well-known/openknowledge-cloud';

export { CAPACITY_THRESHOLDS, DO_SQLITE_LIMIT_BYTES, thresholdOf } from './brain-capacity.ts';

export {
  brainStartupPathnames,
  brainStartupPaths,
  CLOUD_STARTUP_ANSWER_WAIT_MS,
  CLOUD_STARTUP_CONTENT_TYPE,
  CLOUD_STARTUP_ROUTE,
  type CloudStartupPart,
  cloudStartupPath,
  parseCloudStartupPart,
  readyStartupBrainId,
} from './cloud-startup.ts';

export const CLOUD_API_DEPRECATION_DAYS = { beta: 14, stable: 90 } as const;

export const DESKTOP_CLIENT_ID = 'ok-desktop';
export const CLI_CLIENT_ID = 'ok-cli';
export const BROWSER_SESSION_CLIENT_ID = 'ok-cloud-web';

export const REVIEWED_APP_HOSTS: ReadonlySet<string> = new Set(['claude.ai', 'chatgpt.com']);

export const CLOUD_MCP_PATH = '/mcp';
export const CLOUD_BRAIN_MCP_PATH = `${CLOUD_MCP_PATH}/brains`;
export const NATIVE_SIGN_IN_RESOURCE_PATH = '/v1/mcp';

export {
  APP_DOWNLOAD_PAGE_URL,
  BETA_RELEASES_PAGE_URL,
  CLOUD_APP_DOWNLOAD_URL,
  PUBLIC_RELEASES_URL,
  releaseUrlFor,
};

export interface CloudRelease {
  readonly buildSha: string | null;
  readonly minAppVersion: string | null;
  readonly appMajor: number | null;
}

export type CloudReleaseMismatch = 'update-desktop' | 'tools-diverged';

export interface CloudMigrationFingerprint {
  readonly migrationHashes: readonly string[];
}

export interface CloudReleaseFacts extends CloudMigrationFingerprint {
  readonly uploadLimits?: AdvertisedUploadLimits;
}

export function cloudReleaseDocument(
  buildSha: string | undefined,
  facts: CloudReleaseFacts,
  minAppVersion: string | null = currentMinAppVersion(),
  appMajor: number | null = currentCloudAppMajor(),
  fragmentFormat: number = currentFragmentFormat(),
) {
  const sha = buildSha?.trim();
  return {
    buildSha: sha ? sha : null,
    apiVersion: 1,
    minClientApiVersion: 1,
    minAppVersion,
    appMajor,
    fragmentFormat,
    migrationHashes: [...facts.migrationHashes],
    ...(facts.uploadLimits === undefined ? {} : { uploadLimits: facts.uploadLimits }),
  };
}

export function parseCloudMigrationFingerprint(value: unknown): CloudMigrationFingerprint | null {
  if (typeof value !== 'object' || value === null) return null;
  const { migrationHashes } = value as Record<string, unknown>;
  if (!Array.isArray(migrationHashes) || migrationHashes.length === 0) return null;
  if (!migrationHashes.every((hash): hash is string => typeof hash === 'string' && hash !== '')) {
    return null;
  }
  return { migrationHashes };
}

export function parseCloudReleaseUploadMaxSize(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const { uploadLimits } = value as Record<string, unknown>;
  if (typeof uploadLimits !== 'object' || uploadLimits === null) return null;
  const { maxSize } = uploadLimits as Record<string, unknown>;
  return Number.isSafeInteger(maxSize) && (maxSize as number) > 0 ? (maxSize as number) : null;
}

export function parseCloudRelease(value: unknown): CloudRelease | null {
  if (typeof value !== 'object' || value === null) return null;
  const { buildSha, minAppVersion, appMajor } = value as Record<string, unknown>;
  return {
    buildSha: typeof buildSha === 'string' && buildSha !== '' ? buildSha : null,
    minAppVersion:
      typeof minAppVersion === 'string' && parseAppVersion(minAppVersion) !== null
        ? minAppVersion
        : null,
    appMajor:
      Number.isSafeInteger(appMajor) && (appMajor as number) >= 0 ? (appMajor as number) : null,
  };
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type CloudReleaseUnreadReason = number | 'network' | 'timeout' | 'invalid-body';

export type CloudReleaseRead =
  | { readonly kind: 'release'; readonly release: CloudRelease }
  | { readonly kind: 'unread'; readonly reason: CloudReleaseUnreadReason }
  | { readonly kind: 'aborted' };

export interface ReadCloudReleaseOptions {
  readonly fetchImpl?: FetchLike;
  readonly signal?: AbortSignal;
}

const CLOUD_RELEASE_TIMEOUT_MS = 10_000;

export async function readCloudRelease(
  origin: string,
  options: ReadCloudReleaseOptions = {},
): Promise<CloudReleaseRead> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeout = AbortSignal.timeout(CLOUD_RELEASE_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const failed = (reason: 'network' | 'invalid-body'): CloudReleaseRead => {
    if (options.signal?.aborted) return { kind: 'aborted' };
    return { kind: 'unread', reason: timeout.aborted ? 'timeout' : reason };
  };
  let response: Response;
  try {
    response = await fetchImpl(`${origin}${CLOUD_RELEASE_PATH}`, {
      headers: { accept: 'application/json' },
      signal,
    });
  } catch {
    return failed('network');
  }
  if (!response.ok) return { kind: 'unread', reason: response.status };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failed('invalid-body');
  }
  const release = parseCloudRelease(body);
  return release === null
    ? { kind: 'unread', reason: 'invalid-body' }
    : { kind: 'release', release };
}

export async function fetchCloudRelease(
  origin: string,
  fetchImpl?: FetchLike,
): Promise<CloudRelease | null> {
  const read = await readCloudRelease(origin, { fetchImpl });
  return read.kind === 'release' ? read.release : null;
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareAppVersions(left: string, right: string): number | null {
  const a = parseAppVersion(left);
  const b = parseAppVersion(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < 3; index++) {
    const difference = a.core[index] - b.core[index];
    if (difference !== 0) return difference;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0)
    return b.prerelease.length - a.prerelease.length;
  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index++) {
    const difference = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (difference !== 0) return difference;
  }
  return a.prerelease.length - b.prerelease.length;
}

export function appVersionBelowFloor(
  appVersion: string | undefined,
  floor: string | null,
): boolean {
  if (appVersion === undefined || floor === null) return false;
  const order = compareAppVersions(appVersion, floor);
  return order !== null && order < 0;
}

export function cloudReleaseMismatch(
  release: CloudRelease,
  appVersion: string | undefined,
): CloudReleaseMismatch | null {
  if (appVersionBelowFloor(appVersion, release.minAppVersion)) return 'update-desktop';
  const major = appVersion === undefined ? null : appVersionMajor(appVersion);
  return major !== null && release.appMajor !== null && major < release.appMajor
    ? 'tools-diverged'
    : null;
}

function ambientEnv(): Record<string, string | undefined> | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
}

export function currentReleaseVersion(
  env: Readonly<Record<string, string | undefined>> | undefined = ambientEnv(),
): string | undefined {
  const version = env?.OK_RELEASE_VERSION?.trim();
  return version ? version : undefined;
}

export function currentMinAppVersion(): string | null {
  const version = ambientEnv()?.OK_MIN_APP_VERSION?.trim();
  return version && parseAppVersion(version) !== null ? version : null;
}

const FIRST_FRAGMENT_FORMAT = 1;

export function currentFragmentFormat(): number {
  const format = Number(ambientEnv()?.OK_FRAGMENT_FORMAT?.trim() || Number.NaN);
  return Number.isSafeInteger(format) && format >= FIRST_FRAGMENT_FORMAT
    ? Math.min(format, FRAGMENT_FORMAT_VERSION)
    : FIRST_FRAGMENT_FORMAT;
}

export function currentCloudAppMajor(): number | null {
  const major = Number(ambientEnv()?.OK_CLOUD_APP_MAJOR?.trim() || Number.NaN);
  return Number.isSafeInteger(major) && major >= 0 ? major : null;
}

export interface CloudAppRelease {
  readonly version: string;
}

function breakingLine(version: string): string | null {
  const core = parseAppVersion(version)?.core;
  if (core === undefined) return null;
  const [major, minor] = core;
  return major >= 1 ? `${major}` : `0.${minor}`;
}

export function cloudAppFloor(releases: readonly CloudAppRelease[]): string | null {
  const versions = releases
    .map(({ version }) => version)
    .filter((version) => breakingLine(version) !== null)
    .sort((left, right) => compareAppVersions(left, right) ?? 0);
  const newest = versions.at(-1);
  if (newest === undefined) return null;
  const newestLine = breakingLine(newest);
  return versions.find((version) => breakingLine(version) === newestLine) ?? null;
}

export function appVersionMajor(version: string): number | null {
  return parseAppVersion(version)?.core[0] ?? null;
}

export function appUpdateAdvice(cliCommandName: string, downloadUrl: string): string {
  return `Update the app (run \`${cliCommandName} update\`, or download it from ${downloadUrl})`;
}

export const CLOUD_APP_UPDATE_ADVICE = appUpdateAdvice(CLI_NAME, APP_DOWNLOAD_PAGE_URL);

export function cloudMcpUrl(origin: string): string {
  return new URL(CLOUD_MCP_PATH, origin).href;
}

export function cloudBrainMcpUrl(origin: string, brainId: string): string {
  return new URL(`${CLOUD_BRAIN_MCP_PATH}/${encodeURIComponent(brainId)}`, origin).href;
}

export function cloudOutdatedAdvice(origin: string, updateAdvice: string): string {
  return `${updateAdvice}, or connect your agent to the OpenKnowledge Cloud MCP at ${cloudMcpUrl(origin)}.`;
}

export function cloudClientOutdatedSentence(appVersion: string, minAppVersion: string): string {
  return `This OpenKnowledge app (${appVersion}) is older than this Cloud brain supports (${minAppVersion} or newer)`;
}

function nothingRanForOutdatedApp(
  appVersion: string,
  minAppVersion: string,
  advice: string,
): string {
  return `${cloudClientOutdatedSentence(appVersion, minAppVersion)}, so nothing ran. ${advice}`;
}

export function cloudClientOutdatedMessage(
  appVersion: string,
  minAppVersion: string,
  origin: string,
  updateAdvice: string,
): string {
  return nothingRanForOutdatedApp(
    appVersion,
    minAppVersion,
    cloudOutdatedAdvice(origin, updateAdvice),
  );
}

export function cloudApiClientOutdatedMessage(
  appVersion: string,
  minAppVersion: string,
  updateAdvice: string,
): string {
  return nothingRanForOutdatedApp(appVersion, minAppVersion, `${updateAdvice}.`);
}

export const BRAIN_STORAGE_FULL_REASON = 'project-storage-full';

export const BRAIN_FULL_AGENT_MESSAGE =
  'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.';

export const STORAGE_LIMIT_REACHED_REASON = 'storage-limit-reached';

export const STORAGE_LIMIT_REACHED_MESSAGES = {
  documentStorage:
    'This workspace is over its document storage limit (pages and other editable files), so no new document was added. Existing documents can still be edited. Ask the user to delete documents or upgrade the workspace plan.',
  assetStorage:
    'This workspace is over its storage limit for assets, so no new asset was added. Existing assets can still be used. Ask the user to delete assets or upgrade the workspace plan.',
} as const satisfies Record<EntitlementLimitName, string>;

export function brainNearFullAgentMessage(percentFull: number): string {
  return `This brain is ${percentFull}% full. Ask the user to free space by deleting pages and emptying the trash in the app, or move new work to another brain.`;
}

export const GATEWAY_CLIENT_CWD_HEADER = 'openknowledge-client-cwd';
export const GATEWAY_BRAIN_HEADER = 'openknowledge-brain';
export const GATEWAY_BRAIN_ID_HEADER = 'openknowledge-pinned-brain-id';

export const CLOUD_SIGN_IN_METHODS_PATH = '/auth/sign-in-methods';

export const CLOUD_SWITCH_ACCOUNT_PATH = '/auth/switch-account';

export const CLOUD_WELCOME_PATH = '/welcome';

export function isCloudLocalPath(value: string | null): value is string {
  return value !== null && /^\/(?![/\\])/.test(value);
}

export const CLOUD_SOCIAL_PROVIDERS = ['google', 'microsoft', 'github'] as const;

export type CloudSocialProvider = (typeof CLOUD_SOCIAL_PROVIDERS)[number];

export const CLOUD_LAST_LOGIN_METHOD_COOKIE = 'better-auth.last_used_login_method';

export const CLOUD_LAST_LOGIN_METHODS = [...CLOUD_SOCIAL_PROVIDERS, 'email-otp'] as const;

export type CloudLastLoginMethod = (typeof CLOUD_LAST_LOGIN_METHODS)[number];

export interface CloudSignInMethods {
  readonly socialProviders: readonly CloudSocialProvider[];
  readonly emailCode: boolean;
  readonly turnstileSiteKey?: string;
}

export const CLOUD_TURNSTILE_RESPONSE_HEADER = 'x-captcha-response';
export const CLOUD_TURNSTILE_ACTION = 'sign-in';
export const CLOUD_TURNSTILE_REQUIRED = 'TURNSTILE_REQUIRED';
export const CLOUD_TURNSTILE_VERIFICATION_FAILED = 'TURNSTILE_VERIFICATION_FAILED';
export const CLOUD_TURNSTILE_UNAVAILABLE = 'TURNSTILE_UNAVAILABLE';

export const CLOUD_EMAIL_NOT_VERIFIED = 'EMAIL_NOT_VERIFIED';

export const CLOUD_SIGN_UP_CLOSED = 'SIGN_UP_CLOSED';

export const CLOUD_ACCOUNT_SIGN_IN_METHODS = [...CLOUD_SOCIAL_PROVIDERS, 'email'] as const;

export type CloudAccountSignInMethod = (typeof CLOUD_ACCOUNT_SIGN_IN_METHODS)[number];

export const CLOUD_ACCOUNT_IMAGE_SOURCES = ['sign_in', 'default'] as const;

export type CloudAccountImageSource = (typeof CLOUD_ACCOUNT_IMAGE_SOURCES)[number];

export const CLOUD_EMAIL_CODE_LENGTH = 6;

export const CONTROL_PLANE_MAX_DURATION_SECONDS = 30;

export const CONTROL_PLANE_CLIENT_TIMEOUT_MS = (CONTROL_PLANE_MAX_DURATION_SECONDS + 5) * 1000;

export const CLOUD_EMAIL_CODE_MINUTES = 10;

export const CLOUD_EMAIL_CODE_LIMIT_REACHED = 'EMAIL_CODE_LIMIT_REACHED';

export const CLOUD_EMAIL_CODE_SEND_LIMIT_REACHED = 'EMAIL_CODE_SEND_LIMIT_REACHED';

export const CLOUD_EMAIL_CODE_NOT_SENT = 'EMAIL_CODE_NOT_SENT';

export function isCloudSocialProvider(value: unknown): value is CloudSocialProvider {
  return CLOUD_SOCIAL_PROVIDERS.some((id) => id === value);
}

export function parseCloudSignInMethods(value: unknown): CloudSignInMethods | null {
  if (typeof value !== 'object' || value === null) return null;
  const { socialProviders, emailCode, turnstileSiteKey } = value as Record<string, unknown>;
  if (!Array.isArray(socialProviders) || typeof emailCode !== 'boolean') return null;
  if (turnstileSiteKey !== undefined && (typeof turnstileSiteKey !== 'string' || !turnstileSiteKey))
    return null;
  return {
    socialProviders: socialProviders.filter(isCloudSocialProvider),
    emailCode,
    ...(turnstileSiteKey === undefined ? {} : { turnstileSiteKey }),
  };
}

export const CLOUD_CONTENT_ORIGIN_PATH = '/.well-known/openknowledge-content';

export interface CloudContentOrigin {
  readonly origin: string;
}

export function allowsCloudContentScheme(urls: {
  readonly content: URL;
  readonly deployment: URL;
}): boolean {
  if (urls.content.protocol === 'https:') return true;
  return (
    urls.content.protocol === 'http:' &&
    DEV_LOOPBACK_HOSTS.has(urls.content.hostname) &&
    DEV_LOOPBACK_HOSTS.has(urls.deployment.hostname)
  );
}

export function parseCloudContentOrigin(
  value: unknown,
  deployment: URL,
): CloudContentOrigin | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('origin' in value) ||
    typeof value.origin !== 'string'
  )
    return null;
  const url = URL.parse(value.origin);
  if (
    url === null ||
    url.origin !== value.origin ||
    !allowsCloudContentScheme({ content: url, deployment })
  )
    return null;
  return { origin: url.origin };
}
