/**
 * `openknowledge://` deep-link scheme. The parsers keep no Electron import at module top, so unit
 * tests exercise them without a real runtime (precedent #shared-computation-per-surface-rendering, shared computation with per-surface
 * rendering); `registerProtocolHandler` adds the cold-start queue-then-flush path.
 */

/**
 * STOP: the caller must acquire `app.requestSingleInstanceLock()` before `registerProtocolHandler`
 * runs. Without the lock Electron never dispatches `second-instance`, so the CLI-launch argv
 * delivery path is silently dead. The call site is `packages/desktop/src/main/index.ts`.
 */

import { extname, isAbsolute, resolve, win32 } from 'node:path';
import {
  AGENT_SIGN_IN_HOST,
  APP_REVEAL_HOST,
  type CloudBrainUrlParts,
  parseCloudBrainUrl,
  parseCloudPageLink,
  SUPPORTED_DOC_EXTENSIONS,
} from '@inkeep/openknowledge-core';
import { acceptedCloudBrainBaseUrls } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  isValidCloudDocumentPath,
  MAX_CLOUD_LINK_LENGTH,
} from '@inkeep/openknowledge-core/cloud-desktop-link';
import { FOLDER_SYNC_STATUS_LINK } from '@inkeep/openknowledge-core/desktop-bridge';
import { isValidDocRouteAnchor } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainIdentity,
  type CloudServer,
  type PlaceRef,
  parseCloudBrainId,
  parseCloudServer,
  parsePlaceKey,
} from '@inkeep/openknowledge-core/names';
import {
  ICON_QUIT_ARGUMENT,
  MENU_SETTINGS_SECTIONS,
  type MenuSettingsSection,
} from '@inkeep/openknowledge-core/server';
import type { BrainDestination } from '@inkeep/openknowledge-core/shell-bridge';
import { hasControlCharacter } from '@inkeep/openknowledge-core/util/doc-name';
import { isWindowsDriveRoot } from './windows-drive-root.ts';

type OpenKnowledgeUrlTarget =
  | { readonly kind: 'doc'; readonly path: DocumentPath; readonly anchor?: string }
  | { readonly kind: 'folder'; readonly folder: string };

interface ParsedOpenKnowledgeUrl {
  readonly host: 'open';
  readonly project: string;
  readonly target: OpenKnowledgeUrlTarget | null;
  readonly threadId?: string;
  readonly folderSync?: true;
}

function isSafeBrainRelativePath(value: string): boolean {
  return (
    !value.includes('\x00') &&
    !value.includes('\\') &&
    !value.startsWith('/') &&
    !value.split('/').includes('..')
  );
}

const LINK_THREAD_ID = /^[0-9A-Za-z-]{1,128}$/;

function validCloudDocumentLink(
  input: string,
  url: URL,
  address: string,
  brain: CloudBrainUrlParts,
  path: DocumentPath,
): boolean {
  if (input.length > MAX_CLOUD_LINK_LENGTH || hasControlCharacter(input)) return false;
  try {
    decodeURIComponent(url.search);
  } catch {
    return false;
  }
  const params = url.searchParams;
  return (
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (url.pathname === '' || url.pathname === '/') &&
    url.hash === '' &&
    [...params.keys()].every(
      (key) =>
        ['brain', 'project', 'path', 'anchor'].includes(key) && params.getAll(key).length === 1,
    ) &&
    acceptedCloudBrainBaseUrls(brain.origin, brain.projectId).includes(address) &&
    isValidCloudDocumentPath(path)
  );
}

export function admitCloudDeepLink(
  brainUrl: string,
  configuredOrigin: string | undefined,
): CloudBrainUrlParts | null {
  const parts = parseCloudBrainUrl(brainUrl);
  return parts !== null && parts.origin === configuredOrigin ? parts : null;
}

export function parseOpenKnowledgeUrl(
  input: string,
  protocolScheme: string = 'openknowledge',
  options: { readonly cloudProjects?: boolean } = {},
): ParsedOpenKnowledgeUrl | null {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (input.includes('\x00') || /%00/i.test(input)) return null;

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${protocolScheme}:`) return null;
  if (parsed.hostname !== 'open') return null;

  const brain = parsed.searchParams.get('brain');
  const previous = parsed.searchParams.get('project');
  if (brain !== null && previous !== null && brain !== previous) return null;
  const named = brain ?? previous;
  if (parsed.searchParams.has('doc')) return null;
  const rawPath = parsed.searchParams.get('path');
  const rawFolder = parsed.searchParams.get('folder');
  const threadId = options.cloudProjects === true ? parsed.searchParams.get('thread') : null;
  const folderSync =
    options.cloudProjects === true &&
    parsed.searchParams.get(FOLDER_SYNC_STATUS_LINK.param) === FOLDER_SYNC_STATUS_LINK.value;
  if (!named) return null;
  if (threadId !== null && !LINK_THREAD_ID.test(threadId)) return null;
  if (folderSync && (threadId !== null || rawPath != null || rawFolder != null)) return null;
  if (rawPath != null && rawFolder != null) return null;
  if (rawPath == null && rawFolder == null && options.cloudProjects !== true) return null;
  if (named.includes('\x00')) return null;

  const opened = openTarget(rawPath, rawFolder, parsed.searchParams.get('anchor'));
  if (opened === null) return null;

  const cloudBrain = options.cloudProjects === true ? parseCloudBrainUrl(named) : null;
  if (cloudBrain === null) {
    if (!isAbsolute(named)) return null;
    if (named.split(/[/\\]/).includes('..')) return null;
  } else if (
    opened.target?.kind === 'doc' &&
    !validCloudDocumentLink(input, parsed, named, cloudBrain, opened.target.path)
  ) {
    return null;
  }

  return {
    host: 'open',
    project: cloudBrain?.projectUrl ?? resolve(named),
    target: opened.target,
    ...(threadId === null ? {} : { threadId }),
    ...(folderSync ? { folderSync: true as const } : {}),
  };
}

function openTarget(
  rawPath: string | null,
  rawFolder: string | null,
  anchor: string | null,
): { readonly target: OpenKnowledgeUrlTarget | null } | null {
  if (anchor !== null && (rawPath === null || !isValidDocRouteAnchor(anchor))) return null;
  if (rawPath !== null) {
    const path = DocumentPathSchema.safeParse(rawPath);
    return path.success && isSafeBrainRelativePath(path.data)
      ? { target: { kind: 'doc', path: path.data, ...(anchor === null ? {} : { anchor }) } }
      : null;
  }
  if (rawFolder === null) return { target: null };
  return rawFolder.length > 0 && isSafeBrainRelativePath(rawFolder)
    ? { target: { kind: 'folder', folder: rawFolder } }
    : null;
}

interface ParsedOpenKnowledgeFileUrl {
  readonly host: 'open';
  readonly file: string;
}

export function parseOpenKnowledgeFileUrl(
  input: string,
  protocolScheme: string = 'openknowledge',
): ParsedOpenKnowledgeFileUrl | null {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (input.includes('\x00') || /%00/i.test(input)) return null;

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${protocolScheme}:`) return null;
  if (parsed.hostname !== 'open') return null;

  const file = parsed.searchParams.get('file');
  if (!file) return null;
  const path = absoluteFilePath(file);
  return path === null ? null : { host: 'open', file: path };
}

function absoluteFilePath(file: string): string | null {
  if (file.includes('\x00')) return null;
  if (!isAbsolute(file)) return null;
  if (file.split(/[/\\]/).includes('..')) return null;
  return resolve(file);
}

const SCREEN_TARGETS = ['settings', 'report-bug', 'sign-in'] as const;
export type ScreenTarget = (typeof SCREEN_TARGETS)[number];

export type ScreenSection = MenuSettingsSection;

interface ParsedScreenUrl {
  readonly host: 'screen';
  readonly name: ScreenTarget;
  readonly section?: ScreenSection;
}

function isScreenTarget(value: string): value is ScreenTarget {
  return (SCREEN_TARGETS as readonly string[]).includes(value);
}

function isScreenSection(value: string | null): value is ScreenSection {
  return value !== null && (MENU_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

export function parseScreenUrl(
  input: string,
  protocolScheme: string = 'openknowledge',
): ParsedScreenUrl | null {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (input.includes('\x00') || /%00/i.test(input)) return null;

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${protocolScheme}:`) return null;
  if (parsed.hostname !== 'screen') return null;

  const name = parsed.searchParams.get('name');
  if (!name) return null;
  if (!isScreenTarget(name)) return null;

  const section = parsed.searchParams.get('section');
  return isScreenSection(section) ? { host: 'screen', name, section } : { host: 'screen', name };
}

export const NEW_WINDOW_ARGUMENT = '--ok-new-window';

type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export type AppLink =
  | {
      readonly kind: 'home';
      readonly place: PlaceRef;
      readonly destination: Extract<BrainDestination, { readonly kind: 'agent-session' }>;
    }
  | {
      readonly kind: 'cloud-brain';
      readonly brain: CloudBrainIdentity;
      readonly destination?: BrainDestination;
    }
  | { readonly kind: 'cloud-page'; readonly server: CloudServer; readonly path: string }
  | { readonly kind: 'folder'; readonly folder: string; readonly destination?: BrainDestination }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'settings'; readonly section?: ScreenSection }
  | { readonly kind: 'report-bug' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'agent-sign-in' }
  | { readonly kind: 'reveal' }
  | { readonly kind: 'new-window' };

export type FileOrFolderLink = Extract<AppLink, { readonly kind: 'file' | 'folder' }>;

export type LinkLocation =
  | { readonly kind: 'computer'; readonly name: string }
  | { readonly kind: 'unrecognized' };

const DEVICE_ROOT = /^\\\\[?.]\\/;
const DEVICE_SHARE = /^\\\\[?.]\\(?:UNC|GLOBALROOT\\Device\\Mup)(?:\\;[^\\]*)?\\([^\\;][^\\]*)/i;
const SHARE = /^\\\\(?:;[^\\]*\\)?([^\\;][^\\]*)\\[^\\]+(?:\\|$)/;
const WEB_FOLDER_SUFFIX = /(?:@SSL)?(?:@\d+)?$/i;

function locationToAskAbout(
  link: FileOrFolderLink,
  platform: NodeJS.Platform,
): LinkLocation | null {
  if (platform !== 'win32') return null;
  const path = link.kind === 'file' ? link.path : link.folder;
  const { root } = win32.parse(path);
  if (isWindowsDriveRoot(root)) return null;
  const name = (DEVICE_ROOT.test(root) ? DEVICE_SHARE : SHARE)
    .exec(path)?.[1]
    ?.replace(WEB_FOLDER_SUFFIX, '');
  return name ? { kind: 'computer', name } : { kind: 'unrecognized' };
}

export function cloudBrainOfUrl(brainUrl: string): CloudBrainIdentity | null {
  const parts = parseCloudBrainUrl(brainUrl);
  if (parts === null) return null;
  const server = parseCloudServer(parts.origin);
  const brainId = parseCloudBrainId(parts.projectId);
  return server === undefined || brainId === undefined ? null : { host: 'cloud', server, brainId };
}

function linkDestination(parsed: ParsedOpenKnowledgeUrl): BrainDestination | undefined {
  if (parsed.threadId !== undefined) {
    return { kind: 'agent-session', agentSession: parsed.threadId };
  }
  if (parsed.folderSync === true) return { kind: 'folder-sync' };
  return parsed.target ?? undefined;
}

export function parseHomeChatUrl(
  input: string,
  protocolScheme: string,
): Extract<AppLink, { kind: 'home' }> | null | undefined {
  if (input.includes('\x00') || /%00/i.test(input)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== `${protocolScheme}:` || parsed.hostname !== 'open') return undefined;
  const key = parsed.searchParams.get('home');
  if (key === null) return undefined;
  const place = parsePlaceKey(key);
  const thread = parsed.searchParams.get('thread');
  if (place === undefined || thread === null || !LINK_THREAD_ID.test(thread)) return null;
  return { kind: 'home', place, destination: { kind: 'agent-session', agentSession: thread } };
}

export function parseAppLink(
  input: string,
  protocolScheme: string = 'openknowledge',
  options: { readonly cloudProjects?: boolean } = {},
): AppLink | null {
  if (options.cloudProjects === true) {
    const page = parseCloudPageLink(input);
    if (page !== null) return { kind: 'cloud-page', server: page.server, path: page.path };
  }
  if (hasAppHost(input, AGENT_SIGN_IN_HOST, protocolScheme)) return { kind: 'agent-sign-in' };
  if (hasAppHost(input, APP_REVEAL_HOST, protocolScheme)) return { kind: 'reveal' };
  const screen = parseScreenUrl(input, protocolScheme);
  if (screen !== null) {
    if (screen.name === 'report-bug') return { kind: 'report-bug' };
    if (screen.name === 'sign-in') return { kind: 'sign-in' };
    return screen.section === undefined
      ? { kind: 'settings' }
      : { kind: 'settings', section: screen.section };
  }
  const file = parseOpenKnowledgeFileUrl(input, protocolScheme);
  if (file !== null) return { kind: 'file', path: file.file };
  if (options.cloudProjects === true) {
    const home = parseHomeChatUrl(input, protocolScheme);
    if (home !== undefined) return home;
  }
  const parsed = parseOpenKnowledgeUrl(input, protocolScheme, options);
  if (parsed === null) return null;
  const destination = linkDestination(parsed);
  const destinationField = destination === undefined ? {} : { destination };
  const brain = options.cloudProjects === true ? cloudBrainOfUrl(parsed.project) : null;
  return brain === null
    ? { kind: 'folder', folder: parsed.project, ...destinationField }
    : { kind: 'cloud-brain', brain, ...destinationField };
}

function hasAppHost(input: string, host: string, protocolScheme: string): boolean {
  if (typeof input !== 'string' || input.length === 0) return false;
  try {
    const parsed = new URL(input);
    return parsed.protocol === `${protocolScheme}:` && parsed.hostname === host;
  } catch {
    return false;
  }
}

interface ProtocolHandlerDeps {
  routeLink(link: AppLink): void;
  confirmLinkDestination(link: FileOrFolderLink, location: LinkLocation): Promise<boolean>;
  app: {
    on(event: 'open-url', cb: (event: { preventDefault: () => void }, url: string) => void): void;
    on(event: 'open-file', cb: (event: { preventDefault: () => void }, path: string) => void): void;
    on(
      event: 'continue-activity',
      cb: (
        event: { preventDefault: () => void },
        type: string,
        userInfo: unknown,
        details: { readonly webpageURL?: string },
      ) => void,
    ): void;
    on(event: 'second-instance', cb: (event: unknown, argv: readonly string[]) => void): void;
    on(event: 'will-quit', cb: () => void): void;
    whenReady(): Promise<void>;
    isPackaged: boolean;
    setAsDefaultProtocolClient(scheme: string): boolean;
    removeAsDefaultProtocolClient(scheme: string): boolean;
  };
  registerDevProtocol?: boolean;
  getInitialArgv?: () => readonly string[];
  onRelaunchWithoutTarget?(): void;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  platform?: NodeJS.Platform;
  protocolScheme?: string;
  cloudProjects?: boolean;
  cloudServer?: () => CloudServer | null;
  registerWithOperatingSystem?: boolean;
  log?: {
    warn(obj: Record<string, unknown>, msg: string): void;
    info?(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}

interface ProtocolHandlerControl {
  drainQueuedUrls(): void;
  routeUrl(url: string): void;
  waitForUrlLaunchSettled(): Promise<void>;
}

const URL_LAUNCH_SETTLE_GRACE_MS = 250;

const BROWSING_WEB_ACTIVITY = 'NSUserActivityTypeBrowsingWeb';

export function registerProtocolHandler(deps: ProtocolHandlerDeps): ProtocolHandlerControl {
  const schedule = deps.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
  const platform = deps.platform ?? process.platform;
  const protocolScheme = deps.protocolScheme ?? 'openknowledge';
  const urlQueue: (() => void)[] = [];
  let flushed = false;

  let settled = false;
  const { promise: settlePromise, resolve: settleResolve } = Promise.withResolvers<void>();
  const settleNow = (): void => {
    if (settled) return;
    settled = true;
    settleResolve();
  };

  if (deps.registerWithOperatingSystem !== false) {
    if (deps.app.isPackaged) {
      try {
        const ok = deps.app.setAsDefaultProtocolClient(protocolScheme);
        if (!ok) {
          deps.log?.error(
            {},
            '[url-scheme] packaged setAsDefaultProtocolClient returned false — openknowledge:// links may not reach this install',
          );
        }
      } catch (err) {
        deps.log?.error({ err }, '[url-scheme] packaged setAsDefaultProtocolClient failed');
      }
    } else if (deps.registerDevProtocol !== true) {
      deps.log?.info?.(
        { protocolScheme },
        '[url-scheme] this dev build is not registered for the protocol, so its links go to whichever app owns the scheme, or nowhere; set OK_DEV_PROTOCOL=1 to claim it',
      );
    } else {
      try {
        const ok = deps.app.setAsDefaultProtocolClient(protocolScheme);
        if (!ok) {
          deps.log?.warn(
            {},
            '[url-scheme] setAsDefaultProtocolClient returned false — dev deep-links may not reach this instance',
          );
        } else {
          deps.app.on('will-quit', () => {
            try {
              deps.app.removeAsDefaultProtocolClient(protocolScheme);
            } catch (err) {
              deps.log?.warn(
                { err },
                '[url-scheme] removeAsDefaultProtocolClient failed on will-quit',
              );
            }
          });
        }
      } catch (err) {
        deps.log?.warn({ err }, '[url-scheme] setAsDefaultProtocolClient failed');
      }
    }
  }

  const logConsent = (outcome: 'approved' | 'declined' | 'prompt-failed'): void => {
    deps.log?.info?.({ outcome }, '[receive] action=link-consent');
  };

  const askThenRoute = (link: FileOrFolderLink, location: LinkLocation): void => {
    void deps.confirmLinkDestination(link, location).then(
      (approved) => {
        logConsent(approved ? 'approved' : 'declined');
        if (approved) deps.routeLink(link);
      },
      (err: unknown) => {
        deps.log?.error({ err }, '[url-scheme] link destination prompt failed');
        logConsent('prompt-failed');
      },
    );
  };

  const askOrRoute = (link: FileOrFolderLink): void => {
    const location = locationToAskAbout(link, platform);
    if (location === null) deps.routeLink(link);
    else askThenRoute(link, location);
  };

  const routeUrl = (url: string): void => {
    const link = parseAppLink(url, protocolScheme, { cloudProjects: deps.cloudProjects });
    if (link === null) {
      deps.log?.warn({}, '[url-scheme] dropped malformed URL');
      return;
    }
    switch (link.kind) {
      case 'file':
      case 'folder':
        askOrRoute(link);
        return;
      case 'home':
      case 'cloud-brain':
      case 'cloud-page':
      case 'settings':
      case 'report-bug':
      case 'sign-in':
      case 'agent-sign-in':
      case 'reveal':
      case 'new-window':
        deps.routeLink(link);
        return;
      default:
        link satisfies never;
    }
  };

  const drainAll = (): void => {
    flushed = true;
    while (urlQueue.length > 0) urlQueue.shift()?.();
  };

  const enqueueOrRun = (route: () => void): void => {
    if (flushed) route();
    else urlQueue.push(route);
  };

  const enqueueOrRouteLink = (link: AppLink): void => {
    enqueueOrRun(() => deps.routeLink(link));
  };

  const enqueueOrRoute = (url: string): void => {
    settleNow();
    enqueueOrRun(() => routeUrl(url));
  };

  const routeSystemOpen = (link: AppLink): void => {
    deps.routeLink(link);
  };

  const enqueueOrRouteFile = (filePath: string, route: (link: FileOrFolderLink) => void): void => {
    settleNow();
    const path = absoluteFilePath(filePath);
    if (path === null) deps.log?.warn({}, '[url-scheme] dropped malformed URL');
    else enqueueOrRun(() => route({ kind: 'file', path }));
  };

  deps.app.on('open-url', (event, url) => {
    event.preventDefault();
    enqueueOrRoute(url);
  });

  deps.app.on('continue-activity', (event, type, _userInfo, { webpageURL }) => {
    if (type !== BROWSING_WEB_ACTIVITY || webpageURL === undefined) return;
    const link = parseAppLink(webpageURL, protocolScheme, { cloudProjects: deps.cloudProjects });
    if (link?.kind !== 'cloud-page') {
      deps.log?.warn({}, '[receive] action=continue-activity outcome=no-page-of-a-brain');
      return;
    }
    if (link.server !== deps.cloudServer?.()) {
      deps.log?.warn({}, '[receive] action=continue-activity outcome=another-cloud');
      return;
    }
    event.preventDefault();
    deps.log?.info?.({}, '[receive] action=continue-activity');
    settleNow();
    enqueueOrRouteLink(link);
  });

  deps.app.on('open-file', (event, filePath) => {
    event.preventDefault();
    enqueueOrRouteFile(filePath, routeSystemOpen);
  });

  const isLink = (arg: string): boolean =>
    arg.slice(0, protocolScheme.length + 1).toLowerCase() === `${protocolScheme}:`;

  const ingestArgv = (argv: readonly string[]): number => {
    const routeFile = argv.some(isLink) ? askOrRoute : routeSystemOpen;
    let urlArguments = 0;
    let fileArguments = 0;
    let unencodableArguments = 0;
    for (const arg of argv) {
      if (isLink(arg)) {
        urlArguments += 1;
        enqueueOrRoute(arg);
      } else if (arg === NEW_WINDOW_ARGUMENT) {
        urlArguments += 1;
        enqueueOrRouteLink({ kind: 'new-window' });
      } else if (
        platform === 'win32' &&
        deps.app.isPackaged &&
        isAbsolute(arg) &&
        (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(extname(arg).toLowerCase())
      ) {
        if (!arg.isWellFormed()) {
          unencodableArguments += 1;
          continue;
        }
        fileArguments += 1;
        enqueueOrRouteFile(arg, routeFile);
      }
    }
    deps.log?.info?.(
      { argvLength: argv.length, urlArguments, fileArguments, unencodableArguments },
      '[receive] action=argv-scan',
    );
    return urlArguments + fileArguments;
  };

  deps.app.on('second-instance', (_event, argv) => {
    if (argv.includes(ICON_QUIT_ARGUMENT)) return;
    if (ingestArgv(argv) === 0) deps.onRelaunchWithoutTarget?.();
  });

  ingestArgv(deps.getInitialArgv?.() ?? []);

  void deps.app.whenReady().then(() => {
    if (platform === 'darwin') {
      schedule(() => settleNow(), URL_LAUNCH_SETTLE_GRACE_MS);
    }
  });

  return {
    drainQueuedUrls: () => drainAll(),
    routeUrl: (url) => enqueueOrRoute(url),
    waitForUrlLaunchSettled: () => (platform === 'darwin' ? settlePromise : Promise.resolve()),
  };
}
