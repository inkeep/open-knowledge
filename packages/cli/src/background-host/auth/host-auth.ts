import { execFile } from 'node:child_process';
import type { Server } from 'node:net';
import { join } from 'node:path';
import type { DesktopProduct } from '@inkeep/openknowledge-core';
import {
  type AccountSignInStep,
  CloudAuthError,
  type CloudAuthLogger,
  type CloudCredentialStore,
  cloudTokenReject,
  createCloudCredentialStore,
  createCloudTokenProvider,
  createNativeAccountAuth,
  discoverIssuer,
  isolatedKeyringService,
  type NativeAccountAuthDeps,
  type NativeAccountHolder,
  nativeMcpResource,
  RELAYED_ACCOUNT_AUTH_METHODS,
  serveRelayedAccountAuth,
  trustedCloudOrigin,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  type AppAccountAnswer,
  type AppUpdateReport,
  backgroundHostPaths,
  type CallAdmission,
  type ControlConnection,
  type ControlHandler,
  cloudBrainBoundFolders,
  credentialPersistence,
  ensureUploadsFolder,
  type FederatedMcpPointer,
  readFederatedMcpPointer,
  serveCloudTokens,
  serveMethodRelay,
  uploadsRoot,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_CLOUD_SERVER_URL } from '../../../../core/src/cloud-default.ts';
import {
  type ClearHostSignInResult,
  clearHostSignInCredentials,
} from '../../auth/github-credential-cleanup.ts';
import { launchCloudLoginUrl } from '../../commands/browser.ts';
import { selectedCredentialStore } from '../../commands/cli-auth.ts';
import { updateWithAppClosed } from '../../commands/update-next-step.ts';
import { failureCode } from '../endpoint/failure-code.ts';
import type { StartStep } from '../host/start-retries.ts';
import {
  LAUNCHCTL_TIMEOUT_MS,
  type LaunchctlPrint,
  readShipItJob,
  shipItTarget,
} from '../ship-it.ts';
import { type TerminalSignInEnd, terminalSignInEnding } from './terminal-sign-in.ts';

const appNotReadyMessage = (product: DesktopProduct): string =>
  `${product.productName} is still starting or is not connected to its background process, so it could not check for updates. Try again in a minute.`;

const updateInstallingMessage = (product: DesktopProduct): string =>
  `${product.productName} is installing an update, so it was not opened. Run \`${product.cliCommandName} update --check\` again in a minute to see the installed version.`;

const printLaunchctl = (args: readonly string[]): Promise<LaunchctlPrint> =>
  new Promise((resolve) => {
    execFile(
      '/bin/launchctl',
      [...args],
      { timeout: LAUNCHCTL_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout, stderr: '' });
        resolve({
          code: typeof error.code === 'number' ? error.code : 1,
          stdout: '',
          stderr: String(stderr || error.message).trim(),
        });
      },
    );
  });

export async function shipItInstalling(
  product: DesktopProduct,
  log: (message: string) => void,
  deps: {
    readonly platform?: NodeJS.Platform;
    readonly uid?: number;
    readonly launchctl?: (args: readonly string[]) => Promise<LaunchctlPrint>;
  } = {},
): Promise<boolean> {
  const uid = deps.uid ?? process.getuid?.();
  if ((deps.platform ?? process.platform) !== 'darwin' || uid === undefined) return false;
  const target = shipItTarget(product, uid);
  const job = readShipItJob(await (deps.launchctl ?? printLaunchctl)(['print', target]));
  if (job.kind === 'unreadable') {
    log(
      hostLogLine(
        'cloud-auth',
        'warn',
        { target, code: job.code, stderr: job.stderr },
        'could not read the ShipIt job, so the update request treats no install as running',
      ),
    );
    return false;
  }
  if (job.kind === 'installing') return true;
  if (job.kind === 'unrecognized')
    log(
      hostLogLine(
        'cloud-auth',
        'warn',
        { target, state: job.state },
        'the ShipIt job reported a state the update request does not recognize, so it treats no install as running',
      ),
    );
  return false;
}

function fetchFailure(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : String(error);
}

function logValue(_key: string, value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const code = (value as { code?: unknown }).code;
  return { message: value.message, ...(code === undefined ? {} : { code }) };
}

export function hostLogLine(
  scope: string,
  level: 'info' | 'warn' | 'error',
  fields: Record<string, unknown>,
  message: string,
): string {
  const prefix = level === 'info' ? scope : `${scope} ${level}`;
  const detail = Object.keys(fields).length === 0 ? '' : ` ${JSON.stringify(fields, logValue)}`;
  return `${prefix} ${message}${detail}`;
}

type AccountChangeListener = (origin: string, signedIn: boolean) => void;

export type CloudReachCheck =
  | { readonly reachable: true }
  | { readonly reachable: false; readonly host: string; readonly failure: string };

export interface HostFrontDoor extends NativeAccountHolder {
  onAccountChange(listener: AccountChangeListener): () => void;
}

export function accountPointerPublisher(
  home: string,
  accountChanged: (resource: string, signedIn: boolean) => void,
): {
  publishPointer(pointer: FederatedMcpPointer): void;
  forgetPointer(resource: string): void;
} {
  return {
    publishPointer: (pointer) => {
      const unchanged = readFederatedMcpPointer(home)?.resource === pointer.resource;
      writeFederatedMcpPointer(home, pointer);
      if (!unchanged) accountChanged(pointer.resource, true);
    },
    forgetPointer: (resource) => {
      if (readFederatedMcpPointer(home)?.resource === resource)
        writeFederatedMcpPointer(home, null);
      accountChanged(resource, false);
    },
  };
}

export interface HostCloudAuthOptions {
  readonly home: string;
  readonly selectedOnly?: boolean;
  readonly clearRetiredSignIn?: (service: string) => Promise<ClearHostSignInResult>;
  readonly product: DesktopProduct;
  readonly log: (message: string) => void;
  readonly appConnection: () => ControlConnection | undefined;
  readonly env?: Record<string, string | undefined>;
  readonly store?: CloudCredentialStore;
  readonly onAccountEndSaved?: NativeAccountAuthDeps['onAccountEndSaved'];
  readonly openExternal?: (url: string) => Promise<void>;
  readonly updateInstalling?: () => Promise<boolean>;
  readonly admitCall?: () => CallAdmission | 'ending';
}

export interface HostCloudAuth {
  readonly frontDoor: HostFrontDoor;
  cloudReachable(origin: string): Promise<CloudReachCheck>;
  readonly trustedOrigin: string | undefined;
  readonly keyringService: string;
  readonly handlers: Readonly<Record<string, ControlHandler>>;
  connectionClosed(connection: ControlConnection): void;
  readonly tokenSocket: Server | undefined;
  readonly passedOver: readonly StartStep[];
  close(): Promise<void>;
}

export function hostCloudOrigin(
  auth: Pick<HostCloudAuth, 'trustedOrigin'> | undefined,
  savedResource: string | undefined,
): string | null {
  if (auth) return auth.trustedOrigin ?? null;
  return new URL(savedResource ?? DEFAULT_CLOUD_SERVER_URL).origin;
}

async function signedInAccountAnswer(
  frontDoor: Pick<NativeAccountHolder, 'signedInAccount'>,
  resource: string,
): Promise<AppAccountAnswer> {
  let origin: string;
  try {
    origin = new URL(resource).origin;
  } catch {
    return { kind: 'bad-request' };
  }
  if (resource !== nativeMcpResource(origin)) return { kind: 'bad-request' };
  const account = await frontDoor.signedInAccount(origin);
  if (account.status === 'signed-in') return { kind: 'account', email: account.email };
  return { kind: account.status === 'signed-out' ? 'signed-out' : 'unavailable' };
}

export async function startHostCloudAuth(options: HostCloudAuthOptions): Promise<HostCloudAuth> {
  const env = options.env ?? process.env;
  const hostService = options.product.hostSignInKeyringService;
  const keyringService = isolatedKeyringService(hostService, env);
  const hostPaths = backgroundHostPaths(options.product, options.home);
  const logger: CloudAuthLogger = {
    info: (fields, message) => options.log(hostLogLine('cloud-auth', 'info', fields, message)),
    warn: (fields, message) => options.log(hostLogLine('cloud-auth', 'warn', fields, message)),
    debug: () => undefined,
  };
  const accountListeners = new Set<AccountChangeListener>();
  const accountChanged = (resource: string, signedIn: boolean) => {
    const origin = new URL(resource).origin;
    for (const listener of accountListeners) queueMicrotask(() => listener(origin, signedIn));
  };
  const all =
    options.store ??
    createCloudCredentialStore({
      logger,
      serviceName: keyringService,
      persistence: credentialPersistence(
        join(hostPaths.dataDir, 'credential-persistence'),
        keyringService,
      ),
      env,
      listAccounts:
        process.platform === 'darwin'
          ? async (service) =>
              (await import('../../native/native-config-static.ts')).listKeyringAccounts(service)
          : undefined,
      loadKeyring: () => import('@napi-rs/keyring'),
    });
  const trustedOrigin = trustedCloudOrigin(env.OK_CLOUD_ORIGIN, DEFAULT_CLOUD_SERVER_URL, (value) =>
    logger.warn({ variable: 'OK_CLOUD_ORIGIN', value }, 'cloud.front-door.origin-invalid'),
  );
  const selected = options.selectedOnly ? trustedOrigin : undefined;
  const store = selectedCredentialStore(all, selected);
  const readPointer = () => readFederatedMcpPointer(options.home, selected);
  const terminalSignIn = terminalSignInEnding({ home: options.home, logger });
  let publications = 0;
  let terminalEnd: Promise<TerminalSignInEnd> = Promise.resolve('none');
  const pointers = accountPointerPublisher(options.home, accountChanged);
  const nativeAuth: NativeAccountHolder = createNativeAccountAuth({
    logger,
    store,
    keyringService,
    clientKind: 'desktop',
    app: options.product,
    env,
    readPointer,
    onAccountEndSaved: options.onAccountEndSaved,
    acceptsOrigin: (origin) => origin === trustedOrigin,
    openExternal:
      options.openExternal ??
      ((url) =>
        new Promise((resolve) => {
          launchCloudLoginUrl(url, () => resolve());
        })),
    publishPointer: (pointer) => {
      pointers.publishPointer(pointer);
      publications += 1;
      const origin = new URL(pointer.resource).origin;
      terminalEnd = terminalSignIn.end({
        origin,
        account: () => nativeAuth.signedInAccount(origin),
        saved: () => readPointer()?.resource === pointer.resource,
      });
    },
    forgetPointer: pointers.forgetPointer,
  });
  const signOutCurrent = nativeAuth.signOut.bind(nativeAuth);
  const clearRetiredSignIn = options.clearRetiredSignIn ?? clearHostSignInCredentials;
  const frontDoor: HostFrontDoor = Object.assign(nativeAuth, {
    onAccountChange: (listener: AccountChangeListener) => {
      accountListeners.add(listener);
      return () => {
        accountListeners.delete(listener);
      };
    },
    signOut: async (origin: string) => {
      const outcome = await signOutCurrent(origin);
      for (const retired of options.product.retiredSignInKeyringServices) {
        const service = isolatedKeyringService(retired, env);
        const cleared = await clearRetiredSignIn(service);
        if (cleared.keychainError !== undefined)
          logger.warn(
            { service, keychainError: cleared.keychainError },
            'cloud.sign-out.retired-sign-in-kept',
          );
      }
      return outcome;
    },
  });
  const warmUp = (resource: string) =>
    frontDoor
      .ensure(new URL(resource).origin, { interactive: false })
      .catch((error) => logger.warn({ resource, err: error }, 'cloud.front-door.resume-failed'));
  void frontDoor
    .resumePendingRevocations()
    .catch((error) => logger.warn({ err: error }, 'cloud.front-door.recovery-failed'));
  const saved = readPointer();
  if (saved) void warmUp(saved.resource);

  const uploads = uploadsRoot(options.product, options.home);
  const uploadsState = await ensureUploadsFolder(uploads);
  if (uploadsState.kind !== 'usable')
    logger.warn({ cause: uploadsState }, 'cloud.uploads-folder.unusable');
  const passedOver: StartStep[] = [];
  let tokenSocket: Server | undefined;
  const serveTokenSocket = async () => {
    tokenSocket = await serveCloudTokens(
      options.home,
      createCloudTokenProvider(frontDoor, {
        readPointer,
      }),
      {
        update: async (install) => {
          const app = options.appConnection();
          let message = updateWithAppClosed(!install);
          const installing =
            !app &&
            (await (
              options.updateInstalling ?? (() => shipItInstalling(options.product, options.log))
            )());
          if (installing) {
            options.log(
              hostLogLine(
                'cloud-auth',
                'info',
                { install },
                'left the app closed for an update request because its ShipIt job is installing an update',
              ),
            );
            message = updateInstallingMessage(options.product);
          }
          const forwarded = app ? await app.ask('update-from-cli', { install }) : null;
          return (
            (forwarded as AppUpdateReport | null) ?? {
              current: 'unknown',
              available: null,
              action: 'failed',
              channel: 'unknown',
              message: app ? appNotReadyMessage(options.product) : message,
              ...(app || installing ? {} : { appClosed: true }),
            }
          );
        },
        reject: cloudTokenReject({ readPointer, frontDoor }),
        account: (resource) =>
          signedInAccountAnswer(frontDoor, resource).catch((error: unknown) => {
            logger.warn({ failure: failureCode(error) }, 'cloud.account-answer.unread');
            throw error;
          }),
        agentUploadFolders: async (resource) => {
          const bound = cloudBrainBoundFolders(resource, hostPaths.stateRoot);
          if (bound.kind === 'unreadable') {
            logger.warn(
              { registryPath: bound.registryPath, detail: bound.detail },
              'cloud.folder-bindings.unreadable',
            );
            throw new Error('the folder bindings list could not be read');
          }
          return { synced: bound.folders, uploads };
        },
        ...(options.admitCall === undefined ? {} : { admitCall: options.admitCall }),
      },
    );
  };
  try {
    await serveTokenSocket();
  } catch (error) {
    options.log(
      `token socket not served: ${error instanceof Error ? error.message : String(error)}`,
    );
    passedOver.push({
      name: 'sign-in-listener',
      attempt: async () => {
        try {
          await serveTokenSocket();
          return 'done';
        } catch {
          return 'passed-over';
        }
      },
    });
  }

  const signIn: AccountSignInStep = async (origin, signInOptions) => {
    const before = publications;
    const signedIn = await frontDoor.ensure(origin, signInOptions);
    const ended = publications === before ? 'none' : await terminalEnd;
    return { signedIn, replacedOtherTerminalAccount: signedIn && ended === 'other-account' };
  };
  const relayedAuth = serveRelayedAccountAuth(frontDoor, signIn);
  const handlers: Record<string, ControlHandler> = {
    'front-door': (params, connection, progress) =>
      serveMethodRelay(relayedAuth.forConnection(connection.id), RELAYED_ACCOUNT_AUTH_METHODS)(
        params,
        connection,
        progress,
      ),
  };

  return {
    frontDoor,
    cloudReachable: async (origin) => {
      let unreached: Extract<CloudReachCheck, { reachable: false }> | undefined;
      const fetchImpl = (input: string, init?: RequestInit) =>
        fetch(input, init).catch((error: unknown) => {
          unreached = { reachable: false, host: new URL(input).host, failure: fetchFailure(error) };
          throw error;
        });
      try {
        await discoverIssuer(`${origin}/mcp`, { env, fetchImpl });
      } catch (error) {
        const answered = error instanceof CloudAuthError && error.code === 'discovery-failed';
        const unreachable = error instanceof CloudAuthError && error.code === 'cloud-unreachable';
        if (!answered && !(unreachable && unreached)) throw error;
      }
      return unreached ?? { reachable: true };
    },
    trustedOrigin,
    keyringService,
    handlers,
    connectionClosed: (connection) => relayedAuth.connectionClosed(connection.id),
    get tokenSocket() {
      return tokenSocket;
    },
    passedOver,
    close: async () => {
      const terminalSignInClosed = terminalSignIn.close();
      const tokenSocketClosed = new Promise<void>((resolve) => {
        if (!tokenSocket) return resolve();
        tokenSocket.close(() => resolve());
      });
      try {
        await frontDoor.close();
      } finally {
        await tokenSocketClosed;
        await terminalSignInClosed;
      }
    },
  };
}
