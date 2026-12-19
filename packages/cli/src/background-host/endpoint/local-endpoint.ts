import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type OutgoingHttpHeaders, STATUS_CODES } from 'node:http';
import http2, { type Http2SecureServer } from 'node:http2';
import type { Socket } from 'node:net';
import { type Duplex, Readable, type Writable } from 'node:stream';
import { CLOUD_RENDERER_REQUEST_HEADERS } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  isLocalEndpointRelayPath,
  LOCAL_ACCOUNT_PATH,
  LOCAL_BRAINS_PATH,
  LOCAL_CLOUD_RELEASE_PATH,
  LOCAL_CLOUD_SLIDE_SOURCE_PATH,
  LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
  LOCAL_DEVICE_DETECTED_SKILLS_PATH,
  LOCAL_DEVICE_SETTINGS_PATH,
  LOCAL_DEVICE_SKILLS_PATH,
  LOCAL_DEVICE_START_AT_LOGIN_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_EVENT_TYPES,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ME_SETTINGS_PATH,
  LOCAL_ME_SETTINGS_THEMES_PATH,
  type LocalBrainDeleteConflictCode,
  type LocalBrainDeleted,
  LocalBrainDeleteQuerySchema,
  type LocalBrains,
  LocalBrainsQuerySchema,
  type LocalCloudSlideSourceQuery,
  LocalCloudSlideSourceQuerySchema,
  type LocalEndpointEventType,
  type LocalEndpointHandlerOutputs,
  type LocalEndpointState,
  type LocalListedBrain,
  type LocalListOrder,
  localListPage,
  readLocalListCursor,
  StartAtLoginChangeSchema,
  type StartAtLoginChoice,
  type StartAtLoginSchema,
} from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  DeviceBrainIdSchema,
  parseBrainKey,
} from '@inkeep/openknowledge-core/names';
import { PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  admitLocalEndpointRequest,
  admitLocalEndpointUpgrade,
  certificateFingerprint256,
  type LocalEndpointHeaders,
  type LocalEndpointLaunch,
  type LocalEndpointRefusal,
  type LocalEndpointValue,
  makeLocalEndpointCertificate,
} from '@inkeep/openknowledge-core/server';
import {
  settingsUnreadableData,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import type {
  BrainDeleteRefusal,
  BrainDeleteRequest,
  BrainDeletion,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  APP_SHELL_ORIGIN,
  localEndpointStateAnswer,
  PUBLIC_API_CORS_ALLOW_METHODS,
  type SavedThemeRefusal,
} from '@inkeep/openknowledge-server';
import { ifMatchSatisfied } from '@inkeep/openknowledge-server/asset-serving';
import {
  ifMatchFailed,
  type PublicApiErrorEnvelope,
  publicApiErrorEnvelope,
} from '@inkeep/openknowledge-server/public-api-handler';
import { z } from 'zod';
import { isForwardedPublicApiOperation } from './contract-operations.ts';
import type { LocalEndpointDeviceBrainSettings } from './device-brain-settings.ts';
import type { LocalEndpointDeviceSettings } from './device-settings.ts';
import { createLocalEndpointEvents, servesEvents } from './events.ts';
import { failureCode } from './failure-code.ts';
import {
  checkMySettingsChange,
  checkMyThemeId,
  checkMyThemesPage,
  checkMyThemeWrite,
  issuesOf,
  type LocalEndpointMySettings,
  type MySettingsChanged,
  type MySettingsRead,
  type MyThemeRead,
  type MyThemesListed,
  type MyThemeWrite,
  type MyThemeWritten,
} from './me-settings.ts';
import { isUploadPartRoute } from './upload-routes.ts';

type LocalAccount = LocalEndpointHandlerOutputs['account']['get'];
type LocalCloudRelease = LocalEndpointHandlerOutputs['cloudRelease']['get'];
type LoginRegistrationAnswer = z.input<typeof StartAtLoginSchema>;

export type LocalEndpointStartAtLoginChange =
  | { readonly kind: 'changed'; readonly answer: LoginRegistrationAnswer }
  | {
      readonly kind: 'refused';
      readonly reason: 'icon_off' | 'system_refused';
      readonly message: string;
    }
  | { readonly kind: 'unconfirmed'; readonly message: string };

const START_AT_LOGIN_REFUSALS = {
  icon_off: 'START_AT_LOGIN_ICON_OFF',
  system_refused: 'START_AT_LOGIN_SYSTEM_REFUSED',
} as const satisfies Record<
  Extract<LocalEndpointStartAtLoginChange, { kind: 'refused' }>['reason'],
  string
>;

export interface LocalEndpointStartAtLogin {
  read(): Promise<LoginRegistrationAnswer>;
  change(chosen: StartAtLoginChoice): Promise<LocalEndpointStartAtLoginChange>;
}

const ENGINE_LONGEST_PREFLIGHT_MAX_AGE_SECONDS = 7200;

export const LOCAL_ENDPOINT_CLOSE_GRACE_MS = 1_000;

export const MY_SETTINGS_CHANGE_BODY_BYTES = 64 * 1024;

const PREFLIGHT_GRANT: OutgoingHttpHeaders = {
  'access-control-allow-origin': APP_SHELL_ORIGIN,
  'access-control-allow-methods': PUBLIC_API_CORS_ALLOW_METHODS,
  'access-control-allow-headers': [
    LOCAL_ENDPOINT_CAPABILITY_HEADER,
    ...CLOUD_RENDERER_REQUEST_HEADERS.filter((name) => name.toLowerCase() !== 'authorization'),
  ].join(', '),
  'access-control-max-age': String(ENGINE_LONGEST_PREFLIGHT_MAX_AGE_SECONDS),
};

const ANSWER_GRANT: OutgoingHttpHeaders = {
  'access-control-allow-origin': APP_SHELL_ORIGIN,
  'access-control-expose-headers': '*',
};

export type RelayedSocketLine =
  | { readonly event: 'local-endpoint.relay-opened' }
  | { readonly event: 'local-endpoint.relay-joined'; readonly renewed: boolean }
  | {
      readonly event: 'local-endpoint.relay-closed';
      readonly by: 'page' | 'cloud' | 'endpoint';
      readonly code: string;
      readonly failure?: string;
    };

export type LocalEndpointLogEvent =
  | {
      readonly event: 'local-endpoint.refused';
      readonly reason: LocalEndpointRefusal['reason'];
      readonly upgrade: boolean;
    }
  | { readonly event: 'local-endpoint.account-read-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.brains-unlisted'; readonly failure: string }
  | { readonly event: 'local-endpoint.brain-delete-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.cloud-release-unread'; readonly reason: string }
  | {
      readonly event: 'local-endpoint.answered';
      readonly state: LocalEndpointState;
      readonly failure?: string;
    }
  | { readonly event: 'local-endpoint.simulated-offline'; readonly enabled: boolean }
  | { readonly event: 'local-endpoint.device-settings-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.device-skills-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.start-at-login-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.my-settings-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.my-themes-failed'; readonly failure: string }
  | { readonly event: 'local-endpoint.settings-unwatched'; readonly failure: string }
  | { readonly event: 'local-endpoint.account-settings-unread'; readonly reason: string }
  | { readonly event: 'local-endpoint.account-settings-unusable'; readonly fields: string }
  | { readonly event: 'local-endpoint.account-settings-copy-unusable'; readonly fields: string }
  | { readonly event: 'local-endpoint.account-settings-uncopied'; readonly failure: string }
  | { readonly event: 'local-endpoint.this-computers-settings-unremoved'; readonly failure: string }
  | { readonly event: 'local-endpoint.this-computers-themes-unremoved'; readonly failure: string }
  | { readonly event: 'local-endpoint.this-computers-settings-unread' }
  | {
      readonly event: 'local-endpoint.this-computers-themes-unread';
      readonly failure: string;
      readonly someRead: boolean;
    }
  | { readonly event: 'local-endpoint.account-settings-refused'; readonly reason: string }
  | { readonly event: 'local-endpoint.account-theme-refused'; readonly reason: string }
  | { readonly event: 'local-endpoint.account-settings-unconfirmed'; readonly reason: string }
  | { readonly event: 'local-endpoint.account-sign-in-ended' }
  | RelayedSocketLine;

const RELAYED_SOCKET_MESSAGES: Readonly<Record<RelayedSocketLine['event'], string>> = {
  'local-endpoint.relay-opened': 'the local endpoint accepted a socket to relay to the Cloud',
  'local-endpoint.relay-joined': 'the local endpoint joined a relayed socket to the Cloud',
  'local-endpoint.relay-closed': 'a socket the local endpoint relayed to the Cloud closed',
};

export interface EndpointPage {
  readonly gone: AbortSignal;
  readonly closing: AbortSignal;
  state(state: LocalEndpointState, failure?: string): void;
  begin(status: number, headers: OutgoingHttpHeaders): Writable;
}

export interface ForwardedCall {
  readonly method: string;
  readonly address: URL;
  readonly headers: LocalEndpointHeaders;
  readonly body: Readable;
  readonly resendable: boolean;
  readonly page: EndpointPage;
}

export interface RelayedUpgrade {
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly address: URL;
  record(line: RelayedSocketLine): void;
}

export interface LocalEndpointCloud {
  readonly origin: string;
  account(): Promise<LocalAccount | 'cloud_unreachable'>;
  cloudRelease(): Promise<LocalCloudRelease>;
  slideSourceAddress(query: LocalCloudSlideSourceQuery): URL;
  onAccountChange(listener: () => void): () => void;
  forward(call: ForwardedCall): void;
  relay(upgrade: RelayedUpgrade): void;
  closeRelayedSockets(): Promise<void>;
  close(): void;
}

export interface LocalEndpoint {
  readonly value: LocalEndpointValue;
  sendEvent(type: LocalEndpointEventType): void;
  onEventStreamsChanged(listener: (open: number) => void): () => void;
  close(): Promise<void>;
}

interface EndpointRequest extends Readable {
  readonly aborted: boolean;
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly headers: LocalEndpointHeaders;
  readonly httpVersionMajor: number;
}

interface AnsweringSession {
  readonly destroyed: boolean;
  once(event: 'close', listener: () => void): unknown;
}

interface EndpointResponse extends Writable {
  writeHead(statusCode: number, headers?: OutgoingHttpHeaders): unknown;
  readonly req: EndpointRequest;
  readonly headersSent: boolean;
  readonly stream?: { readonly session?: AnsweringSession | undefined } | undefined;
}

export type LocalEndpointDeviceSkills = (request: Request) => Promise<Response | undefined>;

type EndpointRoute =
  | {
      readonly kind: 'brains';
      readonly after: string | undefined;
      readonly limit: number;
      readonly includeTotalCount: boolean;
    }
  | { readonly kind: 'brain-get'; readonly brainId: string }
  | {
      readonly kind: 'brain-delete';
      readonly request: BrainDeleteRequest;
      readonly deleteBrain: DeleteThisComputersBrain;
    }
  | { readonly kind: 'invalid-brain-key' }
  | {
      readonly kind: 'device-settings';
      readonly method: 'GET' | 'PATCH';
      readonly resource: LocalEndpointDeviceSettings;
    }
  | { readonly kind: 'device-skills'; readonly serve: LocalEndpointDeviceSkills }
  | { readonly kind: 'my-settings'; readonly method: 'GET' | 'PATCH' }
  | {
      readonly kind: 'start-at-login';
      readonly method: 'GET' | 'PUT';
      readonly startAtLogin: LocalEndpointStartAtLogin;
    }
  | { readonly kind: 'my-themes-list'; readonly query: string }
  | { readonly kind: 'my-theme-get'; readonly themeId: string }
  | {
      readonly kind: 'my-theme-write';
      readonly write: MyThemeWrite['kind'];
      readonly themeId: string | undefined;
      readonly query: string;
    }
  | { readonly kind: 'account'; readonly cloud: LocalEndpointCloud }
  | { readonly kind: 'cloud-release'; readonly cloud: LocalEndpointCloud }
  | {
      readonly kind: 'forward';
      readonly cloud: LocalEndpointCloud;
      readonly method: string;
      readonly address: URL;
      readonly resendable: boolean;
    }
  | { readonly kind: 'bad-request'; readonly detail?: string }
  | { readonly kind: 'not-found' };

type UpgradeRoute =
  | { readonly kind: 'events' }
  | { readonly kind: 'relay'; readonly cloud: LocalEndpointCloud; readonly address: URL }
  | { readonly kind: 'not-found' };

function answer(
  response: EndpointResponse,
  status: number,
  headers: OutgoingHttpHeaders = {},
  body?: string | Buffer,
): void {
  response.writeHead(status, headers);
  response.end(body);
}

function refuseUpgrade(socket: Duplex, status: number): void {
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

function listen(server: Http2SecureServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOCAL_ENDPOINT_HOST, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No TCP address.'));
      resolve(address.port);
    });
  });
}

function addressOnTheCloud(cloudOrigin: string, target: string): URL {
  const queryAt = target.indexOf('?');
  const address = new URL(cloudOrigin);
  address.pathname = queryAt === -1 ? target : target.slice(0, queryAt);
  address.search = queryAt === -1 ? '' : target.slice(queryAt);
  return address;
}

const THEME_PATH_PREFIX = `${LOCAL_ME_SETTINGS_THEMES_PATH}/`;

function themeIdOf(path: string): string | undefined {
  if (!path.startsWith(THEME_PATH_PREFIX)) return undefined;
  const segment = path.slice(THEME_PATH_PREFIX.length);
  if (segment === '' || segment.includes('/')) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function themeRouteOf(
  method: string | undefined,
  path: string,
  query: string,
): EndpointRoute | undefined {
  if (path === LOCAL_ME_SETTINGS_THEMES_PATH) {
    if (method === 'GET') return { kind: 'my-themes-list', query };
    if (method === 'POST')
      return { kind: 'my-theme-write', write: 'create', themeId: undefined, query };
    return undefined;
  }
  const themeId = themeIdOf(path);
  if (themeId === undefined) return undefined;
  if (method === 'GET') return { kind: 'my-theme-get', themeId };
  if (method === 'PUT') return { kind: 'my-theme-write', write: 'replace', themeId, query };
  if (method === 'DELETE') return { kind: 'my-theme-write', write: 'delete', themeId, query };
  return undefined;
}

const BRAIN_KEY_PARAMETER = '{brainKey}';
const BRAIN_KEY_AT = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.indexOf(BRAIN_KEY_PARAMETER);
const BRAIN_SETTINGS_PATH_PREFIX = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.slice(0, BRAIN_KEY_AT);
const BRAIN_SETTINGS_PATH_SUFFIX = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.slice(
  BRAIN_KEY_AT + BRAIN_KEY_PARAMETER.length,
);

function brainKeySegmentOf(path: string): string | undefined {
  if (path.length < BRAIN_SETTINGS_PATH_PREFIX.length + BRAIN_SETTINGS_PATH_SUFFIX.length)
    return undefined;
  if (!path.startsWith(BRAIN_SETTINGS_PATH_PREFIX) || !path.endsWith(BRAIN_SETTINGS_PATH_SUFFIX))
    return undefined;
  const segment = path.slice(
    BRAIN_SETTINGS_PATH_PREFIX.length,
    path.length - BRAIN_SETTINGS_PATH_SUFFIX.length,
  );
  return segment.includes('/') ? undefined : segment;
}

function brainIdSegmentOf(path: string): string | undefined {
  if (!path.startsWith(`${LOCAL_BRAINS_PATH}/`)) return undefined;
  const segment = path.slice(LOCAL_BRAINS_PATH.length + 1);
  if (segment.length === 0 || segment.includes('/')) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function brainRouteOf(
  method: string | undefined,
  target: string | undefined,
  path: string,
  deleteBrain: DeleteThisComputersBrain | undefined,
): EndpointRoute | undefined {
  if (method !== 'GET' && (method !== 'DELETE' || deleteBrain === undefined)) return undefined;
  const brainId = brainIdSegmentOf(path);
  if (brainId === undefined) return undefined;
  if (method === 'GET') return { kind: 'brain-get', brainId };
  const query = LocalBrainDeleteQuerySchema.safeParse(
    Object.fromEntries(new URLSearchParams((target ?? '').slice(path.length + 1))),
  );
  if (!query.success) return { kind: 'bad-request', detail: refusedQueryPart(query.error) };
  const deviceBrainId = DeviceBrainIdSchema.safeParse(brainId);
  if (!deviceBrainId.success || deleteBrain === undefined) return { kind: 'not-found' };
  return {
    kind: 'brain-delete',
    request: {
      brainId: deviceBrainId.data,
      moveFolderToTrash: query.data.moveFolderToTrash,
    },
    deleteBrain,
  };
}

function routeOf(
  method: string | undefined,
  target: string | undefined,
  {
    cloud,
    deleteBrain,
    deviceSettings,
    deviceBrainSettings,
    deviceSkills,
    startAtLogin,
  }: {
    readonly cloud?: LocalEndpointCloud;
    readonly deleteBrain?: DeleteThisComputersBrain;
    readonly deviceSettings: LocalEndpointDeviceSettings;
    readonly deviceBrainSettings?: LocalEndpointDeviceBrainSettings;
    readonly deviceSkills?: LocalEndpointDeviceSkills;
    readonly startAtLogin?: LocalEndpointStartAtLogin;
  },
): EndpointRoute {
  const path = (target ?? '').split('?', 1)[0];
  if (method === 'GET' && path === LOCAL_BRAINS_PATH) {
    const query = LocalBrainsQuerySchema.safeParse(
      Object.fromEntries(new URLSearchParams((target ?? '').slice(path.length + 1))),
    );
    if (!query.success) return { kind: 'bad-request', detail: refusedQueryPart(query.error) };
    const cursor = readLocalListCursor(query.data.cursor, BrainPositionSchema);
    return cursor.kind === 'malformed'
      ? { kind: 'bad-request', detail: '`cursor` is not a nextCursor of the brain list.' }
      : {
          kind: 'brains',
          after: cursor.after,
          limit: query.data.limit,
          includeTotalCount: query.data.includeTotalCount,
        };
  }
  const brainRoute = brainRouteOf(method, target, path ?? '', deleteBrain);
  if (brainRoute !== undefined) return brainRoute;
  if ((method === 'GET' || method === 'PATCH') && path === LOCAL_ME_SETTINGS_PATH)
    return { kind: 'my-settings', method };
  if ((method === 'GET' || method === 'PATCH') && path === LOCAL_DEVICE_SETTINGS_PATH)
    return { kind: 'device-settings', method, resource: deviceSettings };
  if (
    startAtLogin &&
    (method === 'GET' || method === 'PUT') &&
    path === LOCAL_DEVICE_START_AT_LOGIN_PATH
  )
    return { kind: 'start-at-login', method, startAtLogin };
  if (deviceBrainSettings && (method === 'GET' || method === 'PATCH')) {
    const segment = brainKeySegmentOf(path ?? '');
    if (segment !== undefined) {
      let brain: BrainIdentity | undefined;
      try {
        brain = parseBrainKey(decodeURIComponent(segment));
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
      }
      return brain === undefined
        ? { kind: 'invalid-brain-key' }
        : { kind: 'device-settings', method, resource: deviceBrainSettings(brain) };
    }
  }
  if (
    deviceSkills &&
    [LOCAL_DEVICE_SKILLS_PATH, LOCAL_DEVICE_DETECTED_SKILLS_PATH].some(
      (root) => path === root || path?.startsWith(`${root}/`),
    )
  )
    return { kind: 'device-skills', serve: deviceSkills };
  const queryAt = (target ?? '').indexOf('?');
  const themeRoute = themeRouteOf(
    method,
    path ?? '',
    queryAt === -1 ? '' : (target ?? '').slice(queryAt + 1),
  );
  if (themeRoute !== undefined) return themeRoute;
  if (cloud === undefined || method === undefined) return { kind: 'not-found' };
  const address = addressOnTheCloud(cloud.origin, target ?? '');
  if (method === 'GET' && address.pathname === LOCAL_ACCOUNT_PATH)
    return { kind: 'account', cloud };
  if (method === 'GET' && address.pathname === LOCAL_CLOUD_RELEASE_PATH)
    return { kind: 'cloud-release', cloud };
  if (method === 'GET' && address.pathname === LOCAL_CLOUD_SLIDE_SOURCE_PATH) {
    const query = LocalCloudSlideSourceQuerySchema.safeParse(
      Object.fromEntries(address.searchParams),
    );
    return query.success && Object.values(query.data).every(isSafePathSegment)
      ? {
          kind: 'forward',
          cloud,
          method,
          address: cloud.slideSourceAddress(query.data),
          resendable: true,
        }
      : { kind: 'bad-request' };
  }
  if (isForwardedPublicApiOperation(method, address.pathname))
    return { kind: 'forward', cloud, method, address, resendable: true };
  if (isUploadPartRoute(method, address.pathname))
    return { kind: 'forward', cloud, method, address, resendable: false };
  return { kind: 'not-found' };
}

function upgradeRouteOf(
  target: string | undefined,
  cloud: LocalEndpointCloud | undefined,
): UpgradeRoute {
  if (servesEvents(target)) return { kind: 'events' };
  if (cloud === undefined) return { kind: 'not-found' };
  const address = addressOnTheCloud(cloud.origin, target ?? '');
  return isLocalEndpointRelayPath(address.pathname)
    ? { kind: 'relay', cloud, address }
    : { kind: 'not-found' };
}

const BrainPositionSchema = z.string().min(1);

function refusedQueryPart(error: z.ZodError): string {
  const [issue] = error.issues;
  if (issue === undefined) return 'it could not be read.';
  if (issue.code === 'unrecognized_keys')
    return `it takes no ${issue.keys.map((key) => `\`${key}\``).join(' or ')}.`;
  return `\`${issue.path.join('.')}\` ${issue.message.charAt(0).toLowerCase()}${issue.message.slice(1)}.`;
}

const BY_BRAIN_ID: LocalListOrder<LocalListedBrain, string> = {
  position: (brain) => brain.id,
  compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
};

export type ListThisComputersBrains = (read: {
  readonly continuation: boolean;
}) => LocalListedBrain[] | Promise<LocalListedBrain[]>;

async function answerBrains(
  listBrains: ListThisComputersBrains,
  request: {
    readonly after: string | undefined;
    readonly limit: number;
    readonly includeTotalCount: boolean;
  },
  response: EndpointResponse,
  failed: (failure: string) => void,
): Promise<void> {
  let items: LocalListedBrain[];
  try {
    items = await listBrains({ continuation: request.after !== undefined });
  } catch (error) {
    failed(failureCode(error));
    answerEnvelope(
      response,
      publicApiErrorEnvelope(
        'INTERNAL_SERVER_ERROR',
        'This computer’s brains could not be listed.',
      ),
    );
    return;
  }
  const page = localListPage(items, request, BY_BRAIN_ID);
  answerJson(
    response,
    (request.includeTotalCount
      ? { ...page, totalCount: items.length }
      : page) satisfies LocalBrains,
  );
}

async function answerBrainLookup(
  listBrains: ListThisComputersBrains,
  brainId: string,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let items: LocalListedBrain[];
  try {
    items = await listBrains({ continuation: false });
  } catch (error) {
    event(
      { event: 'local-endpoint.brains-unlisted', failure: failureCode(error) },
      'the local endpoint could not list this computer’s brains',
    );
    if (response.destroyed || response.headersSent) return;
    answerEnvelope(
      response,
      publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'This computer’s brains could not be read.'),
    );
    return;
  }
  if (response.destroyed || response.headersSent) return;
  const brain = items.find((item) => item.id === brainId);
  if (brain === undefined) {
    answerEnvelope(
      response,
      publicApiErrorEnvelope('NOT_FOUND', 'No brain with this ID is on this computer.', undefined, {
        resource: 'brain',
      }),
    );
    return;
  }
  if (response.req.method === 'DELETE') answerPreconditionFailed(response);
  else answerJson(response, brain);
}

export type DeleteThisComputersBrain = (request: BrainDeleteRequest) => Promise<BrainDeletion>;

const DELETE_CONFLICT_CODES = {
  busy: 'CONCURRENT_OPERATION',
  'cloud-move-incomplete': 'CLOUD_MOVE_INCOMPLETE',
  'cloud-move-status-unknown': 'CLOUD_MOVE_STATUS_UNKNOWN',
  'folder-not-confirmed': 'FOLDER_NOT_CONFIRMED',
  'not-stopped': 'BRAIN_NOT_STOPPED',
  'trash-refused': 'TRASH_REFUSED',
  'trash-unavailable': 'TRASH_UNAVAILABLE',
} as const satisfies Record<
  Exclude<BrainDeleteRefusal['reason'], 'not-on-this-computer' | 'not-deleted'>,
  LocalBrainDeleteConflictCode
>;

function deleteRefusalEnvelope(refusal: BrainDeleteRefusal): PublicApiErrorEnvelope {
  switch (refusal.reason) {
    case 'not-on-this-computer':
      return publicApiErrorEnvelope('NOT_FOUND', refusal.message, undefined, { resource: 'brain' });
    case 'not-deleted':
      return publicApiErrorEnvelope('BRAIN_NOT_DELETED', refusal.message, undefined, {
        folderMovedToTrash: refusal.folder?.outcome === 'moved_to_trash',
      });
    default:
      return publicApiErrorEnvelope(DELETE_CONFLICT_CODES[refusal.reason], refusal.message);
  }
}

function answerUnknownDelete(response: EndpointResponse): void {
  if (response.destroyed || response.headersSent) return;
  answerEnvelope(
    response,
    publicApiErrorEnvelope(
      'WRITE_OUTCOME_UNKNOWN',
      'Deletion may still be in progress. Check this computer’s brain list before retrying. If you requested a move, also check the folder and the Trash.',
    ),
  );
}

async function answerBrainDelete(
  route: Extract<EndpointRoute, { readonly kind: 'brain-delete' }>,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let deletion: BrainDeletion;
  try {
    deletion = await route.deleteBrain(route.request);
  } catch (error) {
    event(
      { event: 'local-endpoint.brain-delete-failed', failure: failureCode(error) },
      'the local endpoint could not delete a brain on this computer',
    );
    answerUnknownDelete(response);
    return;
  }
  if (response.destroyed || response.headersSent) return;
  if (deletion.kind === 'refused') {
    answerEnvelope(response, deleteRefusalEnvelope(deletion.refusal));
    return;
  }
  answerJson(response, {
    brainId: route.request.brainId,
    folder: deletion.folder,
  } satisfies LocalBrainDeleted);
}

async function answerAccountRead(
  cloud: LocalEndpointCloud,
  response: EndpointResponse,
  failed: (failure: string) => void,
): Promise<void> {
  let account: LocalAccount | 'cloud_unreachable';
  try {
    account = await cloud.account();
  } catch (error) {
    failed(failureCode(error));
    const internal = publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      'Who is signed in could not be read.',
    );
    answer(response, internal.status, { ...internal.headers, ...ANSWER_GRANT }, internal.body);
    return;
  }
  if (account === 'cloud_unreachable') {
    const state = localEndpointStateAnswer(account);
    answer(response, state.status, { ...state.headers, ...ANSWER_GRANT }, state.body);
    return;
  }
  answerJson(response, account);
}

function requestMatches(response: EndpointResponse, etag?: string): boolean {
  const header = response.req.headers['if-match'];
  const condition = typeof header === 'string' ? header : (header?.join(', ') ?? null);
  return ifMatchSatisfied(condition, etag, true);
}

function answerPreconditionFailed(
  response: EndpointResponse,
  data?: { readonly etag: string },
): void {
  const refusal = ifMatchFailed();
  answerEnvelope(response, publicApiErrorEnvelope(refusal.code, refusal.message, undefined, data));
}

function refuseUnmatchedRequest(response: EndpointResponse): boolean {
  if (requestMatches(response)) return false;
  answerPreconditionFailed(response);
  return true;
}

function answerJson(response: EndpointResponse, value: unknown, status = 200): void {
  if (response.req.method === 'GET' && refuseUnmatchedRequest(response)) return;
  answer(
    response,
    status,
    {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...ANSWER_GRANT,
    },
    JSON.stringify(value),
  );
}

type EndpointLog = (fields: LocalEndpointLogEvent, message: string) => void;

function answerEnvelope(response: EndpointResponse, envelope: PublicApiErrorEnvelope): void {
  answer(response, envelope.status, { ...envelope.headers, ...ANSWER_GRANT }, envelope.body);
}

function answerOwnState(response: EndpointResponse, state: LocalEndpointState, event: EndpointLog) {
  answerEnvelope(response, localEndpointStateAnswer(state));
  event({ event: 'local-endpoint.answered', state }, 'the local endpoint answered a call itself');
}

function answerFailedMySettings(response: EndpointResponse, error: unknown, event: EndpointLog) {
  event(
    { event: 'local-endpoint.my-settings-failed', failure: failureCode(error) },
    'the local endpoint could not read or change your settings',
  );
  answerEnvelope(
    response,
    publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'Your settings could not be read or changed.'),
  );
}

function answerInvalidChange(
  response: EndpointResponse,
  issues: readonly { readonly path: readonly (string | number)[]; readonly message: string }[],
): void {
  const refusal = publicApiErrorEnvelope('BAD_REQUEST', 'Input validation failed');
  answer(
    response,
    refusal.status,
    { ...refusal.headers, ...ANSWER_GRANT },
    JSON.stringify({
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
      data: { issues: issues.map(({ path, message }) => ({ path: [...path], message })) },
    }),
  );
}

function readChangeBody(request: EndpointRequest): Promise<Buffer | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const read = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size <= MY_SETTINGS_CHANGE_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      request.off('data', read);
      request.resume();
      resolve('too-large');
    };
    request.on('data', read);
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}

async function answerMySettingsRead(
  mySettings: LocalEndpointMySettings,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let read: MySettingsRead;
  try {
    read = await mySettings.read();
  } catch (error) {
    answerFailedMySettings(response, error, event);
    return;
  }
  if (read.kind === 'state') answerOwnState(response, read.state, event);
  else answerJson(response, read.settings);
}

function answerSettingsUnreadable(
  response: EndpointResponse,
  unreadable: UnreadableSettings,
): void {
  answerEnvelope(
    response,
    publicApiErrorEnvelope(
      'SETTINGS_UNREADABLE',
      unreadable.message,
      undefined,
      settingsUnreadableData(unreadable),
    ),
  );
}

function answerMySettingsChanged(
  response: EndpointResponse,
  changed: MySettingsChanged,
  event: EndpointLog,
): void {
  switch (changed.kind) {
    case 'settings':
      answerJson(response, changed.settings);
      return;
    case 'invalid':
      answerInvalidChange(response, changed.issues);
      return;
    case 'unreadable':
      answerSettingsUnreadable(response, changed.unreadable);
      return;
    case 'state':
      answerOwnState(response, changed.state, event);
      return;
    case 'cloud-answer':
      answer(response, changed.status, { ...changed.headers, ...ANSWER_GRANT }, changed.body);
      return;
    default:
      changed satisfies never;
  }
}

async function readSettingsChange(
  request: EndpointRequest,
  response: EndpointResponse,
): Promise<{ ok: true; input: unknown } | { ok: false }> {
  const body = await readChangeBody(request);
  if (body === 'too-large') {
    answerEnvelope(
      response,
      publicApiErrorEnvelope(
        'BAD_REQUEST',
        'The request body is larger than any change to settings.',
      ),
    );
    return { ok: false };
  }
  let input: unknown;
  try {
    input = body.byteLength === 0 ? undefined : JSON.parse(body.toString('utf8'));
  } catch {
    answerEnvelope(
      response,
      publicApiErrorEnvelope('BAD_REQUEST', 'The request body is not JSON.'),
    );
    return { ok: false };
  }
  return { ok: true, input };
}

function answerFailedDeviceSettings(
  response: EndpointResponse,
  error: unknown,
  event: EndpointLog,
) {
  event(
    { event: 'local-endpoint.device-settings-failed', failure: failureCode(error) },
    'the local endpoint could not read or change settings kept on this device',
  );
  answerEnvelope(
    response,
    publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      'Settings kept on this device could not be read or changed.',
    ),
  );
}

async function answerDeviceSkills(
  serve: LocalEndpointDeviceSkills,
  request: EndpointRequest,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.startsWith(':') || value === undefined) continue;
    headers.set(name, typeof value === 'string' ? value : value.join(', '));
  }
  const bodiless = request.method === 'GET' || request.method === 'HEAD';
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method ?? 'GET',
    headers,
    ...(bodiless ? {} : { body: Readable.toWeb(request) as ReadableStream, duplex: 'half' }),
  };
  try {
    const answered = await serve(
      new Request(`https://${LOCAL_ENDPOINT_HOST}${request.url ?? ''}`, init),
    );
    if (answered === undefined) {
      answerEnvelope(
        response,
        publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE),
      );
      return;
    }
    answer(
      response,
      answered.status,
      { ...Object.fromEntries(answered.headers), ...ANSWER_GRANT },
      Buffer.from(await answered.arrayBuffer()),
    );
  } catch (error) {
    event(
      { event: 'local-endpoint.device-skills-failed', failure: failureCode(error) },
      'the local endpoint could not read or change a Global skill',
    );
    if (!response.headersSent)
      answerEnvelope(
        response,
        publicApiErrorEnvelope(
          'INTERNAL_SERVER_ERROR',
          'The Global skills could not be read or changed.',
        ),
      );
  }
}

async function answerDeviceSettingsRead(
  device: LocalEndpointDeviceSettings,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let settings: Awaited<ReturnType<LocalEndpointDeviceSettings['read']>>;
  try {
    settings = await device.read();
  } catch (error) {
    answerFailedDeviceSettings(response, error, event);
    return;
  }
  answerJson(response, settings);
}

async function answerDeviceSettingsChange(
  device: LocalEndpointDeviceSettings,
  request: EndpointRequest,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let outcome: Awaited<ReturnType<LocalEndpointDeviceSettings['change']>>;
  try {
    const body = await readSettingsChange(request, response);
    if (!body.ok) return;
    if (!requestMatches(response)) {
      const checked = device.validateChange(body.input);
      if (!checked.success) answerInvalidChange(response, issuesOf(checked.error.issues));
      else answerPreconditionFailed(response);
      return;
    }
    outcome = await device.change(body.input);
  } catch (error) {
    answerFailedDeviceSettings(response, error, event);
    return;
  }
  switch (outcome.kind) {
    case 'stored':
    case 'unchanged':
      answerJson(response, outcome.answer);
      return;
    case 'invalid':
      answerInvalidChange(response, outcome.issues);
      return;
    case 'unreadable':
      answerSettingsUnreadable(response, outcome.unreadable);
      return;
    default:
      outcome satisfies never;
  }
}

function answerFailedStartAtLogin(response: EndpointResponse, error: unknown, event: EndpointLog) {
  event(
    { event: 'local-endpoint.start-at-login-failed', failure: failureCode(error) },
    'the local endpoint could not read or change Start at login',
  );
  answerEnvelope(
    response,
    publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'Start at login could not be read or changed.'),
  );
}

async function answerStartAtLogin(
  route: Extract<EndpointRoute, { readonly kind: 'start-at-login' }>,
  request: EndpointRequest,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let changed: LocalEndpointStartAtLoginChange;
  try {
    if (route.method === 'GET') {
      answerJson(response, await route.startAtLogin.read());
      return;
    }
    const body = await readSettingsChange(request, response);
    if (!body.ok) return;
    const checked = StartAtLoginChangeSchema.safeParse(body.input);
    if (!checked.success) {
      answerInvalidChange(response, issuesOf(checked.error.issues));
      return;
    }
    if (refuseUnmatchedRequest(response)) return;
    changed = await route.startAtLogin.change(checked.data.chosen);
  } catch (error) {
    answerFailedStartAtLogin(response, error, event);
    return;
  }
  if (changed.kind === 'changed') {
    answerJson(response, changed.answer);
    return;
  }
  if (changed.kind === 'unconfirmed') {
    answerEnvelope(response, publicApiErrorEnvelope('WRITE_OUTCOME_UNKNOWN', changed.message));
    return;
  }
  answerEnvelope(
    response,
    publicApiErrorEnvelope(START_AT_LOGIN_REFUSALS[changed.reason], changed.message),
  );
}

async function answerMySettingsChange(
  mySettings: LocalEndpointMySettings,
  request: EndpointRequest,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let changed: MySettingsChanged;
  try {
    const body = await readSettingsChange(request, response);
    if (!body.ok) return;
    const checked = checkMySettingsChange(body.input);
    if (checked.kind === 'invalid') {
      answerInvalidChange(response, checked.issues);
      return;
    }
    if (refuseUnmatchedRequest(response)) return;
    changed = await mySettings.change(checked.change);
  } catch (error) {
    answerFailedMySettings(response, error, event);
    return;
  }
  answerMySettingsChanged(response, changed, event);
}

function answerThemeRefusal(response: EndpointResponse, refusal: SavedThemeRefusal): void {
  switch (refusal.code) {
    case 'PRECONDITION_FAILED':
      answerEnvelope(
        response,
        publicApiErrorEnvelope(refusal.code, refusal.message, undefined, refusal.data),
      );
      return;
    case 'SERVICE_UNAVAILABLE': {
      const envelope = publicApiErrorEnvelope(refusal.code, refusal.message);
      if (refusal.retryAfter) {
        answerEnvelope(response, envelope);
        return;
      }
      const { 'retry-after': _retryAfter, ...headers } = envelope.headers;
      answerEnvelope(response, { ...envelope, headers });
      return;
    }
    case 'BAD_REQUEST':
    case 'SETTINGS_UNREADABLE':
    case 'NAME_TAKEN':
    case 'NOT_FOUND':
      answerEnvelope(response, publicApiErrorEnvelope(refusal.code, refusal.message));
      return;
    default:
      refusal satisfies never;
  }
}

function answerFailedMyThemes(response: EndpointResponse, error: unknown, event: EndpointLog) {
  event(
    { event: 'local-endpoint.my-themes-failed', failure: failureCode(error) },
    'the local endpoint could not list or change your custom themes',
  );
  answerEnvelope(
    response,
    publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      'Your custom themes could not be listed or changed.',
    ),
  );
}

async function answerMyThemesList(
  mySettings: LocalEndpointMySettings,
  query: string,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  const checked = checkMyThemesPage(query);
  if (checked.kind === 'invalid') {
    answerInvalidChange(response, checked.issues);
    return;
  }
  let listed: MyThemesListed;
  try {
    listed = await mySettings.listThemes(checked.page);
  } catch (error) {
    answerFailedMyThemes(response, error, event);
    return;
  }
  switch (listed.kind) {
    case 'list':
      answerJson(response, listed.list);
      return;
    case 'refused':
      answerThemeRefusal(response, listed.refusal);
      return;
    case 'state':
      answerOwnState(response, listed.state, event);
      return;
    case 'cloud-answer':
      answer(response, listed.status, { ...listed.headers, ...ANSWER_GRANT }, listed.body);
      return;
    default:
      listed satisfies never;
  }
}

function answerMyThemeRead(
  response: EndpointResponse,
  read: MyThemeRead,
  event: EndpointLog,
): void {
  switch (read.kind) {
    case 'row':
      if (read.row.kind === 'item') {
        answerJson(response, read.row.theme);
        return;
      }
      answerEnvelope(
        response,
        publicApiErrorEnvelope(
          read.row.retryable ? 'SERVICE_UNAVAILABLE' : 'SETTINGS_UNREADABLE',
          'Stored theme cannot be read',
        ),
      );
      return;
    case 'refused':
      answerThemeRefusal(response, read.refusal);
      return;
    case 'state':
      answerOwnState(response, read.state, event);
      return;
    default:
      read satisfies never;
  }
}

async function answerMyThemeGet(
  mySettings: LocalEndpointMySettings,
  themeId: string,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  const checked = checkMyThemeId(themeId);
  if (checked.kind === 'invalid') {
    answerInvalidChange(response, checked.issues);
    return;
  }
  let read: MyThemeRead;
  try {
    read = await mySettings.readTheme(checked.themeId);
  } catch (error) {
    answerFailedMyThemes(response, error, event);
    return;
  }
  answerMyThemeRead(response, read, event);
}

function answerMyThemeWritten(
  response: EndpointResponse,
  written: MyThemeWritten,
  event: EndpointLog,
): void {
  switch (written.kind) {
    case 'written':
      answerJson(response, written.value, written.status);
      return;
    case 'refused':
      answerThemeRefusal(response, written.refusal);
      return;
    case 'state':
      answerOwnState(response, written.state, event);
      return;
    case 'cloud-answer':
      answer(response, written.status, { ...written.headers, ...ANSWER_GRANT }, written.body);
      return;
    default:
      written satisfies never;
  }
}

async function answerMyThemeWrite(
  mySettings: LocalEndpointMySettings,
  route: Extract<EndpointRoute, { readonly kind: 'my-theme-write' }>,
  request: EndpointRequest,
  response: EndpointResponse,
  event: EndpointLog,
): Promise<void> {
  let written: MyThemeWritten;
  try {
    const body = await readChangeBody(request);
    if (body === 'too-large') {
      answerEnvelope(
        response,
        publicApiErrorEnvelope('BAD_REQUEST', 'The request is larger than any custom theme.'),
      );
      return;
    }
    let input: unknown;
    try {
      input = body.byteLength === 0 ? undefined : JSON.parse(body.toString('utf8'));
    } catch {
      answerEnvelope(
        response,
        publicApiErrorEnvelope('BAD_REQUEST', 'The request body is not JSON.'),
      );
      return;
    }
    const checked = checkMyThemeWrite(route.write, route.themeId, input, route.query);
    if (checked.kind === 'invalid') {
      answerInvalidChange(response, checked.issues);
      return;
    }
    const { write } = checked;
    if (write.kind === 'create') {
      if (refuseUnmatchedRequest(response)) return;
    } else if (!requestMatches(response, write.input.ifMatch)) {
      const current = await mySettings.readTheme(write.input.themeId);
      if (current.kind === 'row' && current.row.kind === 'item')
        answerPreconditionFailed(response, { etag: current.row.theme.etag });
      else answerMyThemeRead(response, current, event);
      return;
    }
    written = await mySettings.writeTheme(write);
  } catch (error) {
    answerFailedMyThemes(response, error, event);
    return;
  }
  answerMyThemeWritten(response, written, event);
}

export async function startLocalEndpoint(options: {
  readonly event: (fields: LocalEndpointLogEvent, message: string) => void;
  readonly listBrains: ListThisComputersBrains;
  readonly deleteBrain?: DeleteThisComputersBrain;
  readonly deviceSettings: LocalEndpointDeviceSettings;
  readonly deviceBrainSettings?: LocalEndpointDeviceBrainSettings;
  readonly deviceSkills?: LocalEndpointDeviceSkills;
  readonly startAtLogin?: LocalEndpointStartAtLogin;
  readonly mySettings: LocalEndpointMySettings;
  readonly cloud?: LocalEndpointCloud;
  readonly admitCall?: () => (() => void) | 'ending';
}): Promise<LocalEndpoint> {
  const certificate = makeLocalEndpointCertificate();
  const server = http2.createSecureServer({
    key: certificate.keyPem,
    cert: certificate.certificatePem,
    allowHTTP1: true,
  });
  const connections = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  const launch: LocalEndpointLaunch = {
    port: await listen(server),
    capability: randomBytes(32).toString('base64url'),
  };
  const callsInFlight = new Map<AbortController, AnsweringSession | undefined>();
  const deletions = new Map<Promise<void>, EndpointResponse>();
  let ending = false;

  const refused = (refusal: LocalEndpointRefusal, upgrade: boolean) =>
    options.event(
      { event: 'local-endpoint.refused', reason: refusal.reason, upgrade },
      'the local endpoint refused a request',
    );

  const pageOf = (response: EndpointResponse): EndpointPage => {
    const gone = new AbortController();
    const closing = new AbortController();
    callsInFlight.set(closing, response.stream?.session);
    response.once('close', () => {
      callsInFlight.delete(closing);
      if (!response.writableEnded) gone.abort();
    });
    return {
      gone: gone.signal,
      closing: closing.signal,
      state: (state, failure) => {
        if (response.headersSent || gone.signal.aborted) return;
        const own = localEndpointStateAnswer(state);
        answer(response, own.status, { ...own.headers, ...ANSWER_GRANT }, own.body);
        options.event(
          {
            event: 'local-endpoint.answered',
            state,
            ...(failure === undefined ? {} : { failure }),
          },
          'the local endpoint answered a Cloud call itself',
        );
      },
      begin: (status, headers) => {
        response.writeHead(status, { ...headers, ...ANSWER_GRANT });
        return response;
      },
    };
  };

  server.on('request', (request: EndpointRequest, response: EndpointResponse) => {
    const admission = admitLocalEndpointRequest(
      { method: request.method, headers: request.headers },
      launch,
    );
    if (admission.kind === 'refused') {
      refused(admission, false);
      answer(
        response,
        admission.status,
        request.httpVersionMajor === 1 ? { connection: 'close' } : {},
      );
      return;
    }
    if (admission.kind === 'preflight') {
      answer(response, 204, PREFLIGHT_GRANT);
      return;
    }
    const letGo = ending ? 'ending' : options.admitCall?.();
    if (letGo === 'ending') {
      answer(response, 503, {
        ...ANSWER_GRANT,
        ...(request.httpVersionMajor === 1 ? { connection: 'close' } : {}),
      });
      return;
    }
    if (letGo !== undefined) response.once('close', letGo);
    const route = routeOf(request.method, request.url, options);
    if (route.kind === 'brains') {
      void answerBrains(options.listBrains, route, response, (failure) =>
        options.event(
          { event: 'local-endpoint.brains-unlisted', failure },
          'the local endpoint could not list this computer’s brains',
        ),
      );
      return;
    }
    if (route.kind === 'brain-get') {
      void answerBrainLookup(options.listBrains, route.brainId, response, options.event);
      return;
    }
    if (route.kind === 'brain-delete') {
      request.once('data', () => {
        answerEnvelope(
          response,
          publicApiErrorEnvelope(
            'BAD_REQUEST',
            'Omit the request body. Pass moveFolderToTrash in the query.',
          ),
        );
      });
      request.once('end', () => {
        if (response.headersSent || response.destroyed || request.aborted) return;
        if (ending) {
          answer(response, 503, ANSWER_GRANT);
          return;
        }
        if (!requestMatches(response)) {
          pageOf(response).closing.addEventListener('abort', () => {
            if (!response.destroyed && !response.headersSent) answer(response, 503, ANSWER_GRANT);
          });
          void answerBrainLookup(
            options.listBrains,
            route.request.brainId,
            response,
            options.event,
          );
          return;
        }
        if (letGo !== undefined) response.off('close', letGo);
        const deletion = answerBrainDelete(route, response, options.event);
        deletions.set(deletion, response);
        void deletion.finally(() => {
          deletions.delete(deletion);
          letGo?.();
        });
      });
      request.resume();
      return;
    }
    if (route.kind === 'invalid-brain-key') {
      answerEnvelope(response, publicApiErrorEnvelope('BAD_REQUEST', 'The brain key is invalid.'));
      return;
    }
    if (route.kind === 'device-settings') {
      void (route.method === 'GET'
        ? answerDeviceSettingsRead(route.resource, response, options.event)
        : answerDeviceSettingsChange(route.resource, request, response, options.event));
      return;
    }
    if (route.kind === 'device-skills') {
      void answerDeviceSkills(route.serve, request, response, options.event);
      return;
    }
    if (route.kind === 'start-at-login') {
      void answerStartAtLogin(route, request, response, options.event);
      return;
    }
    if (route.kind === 'my-settings') {
      void (route.method === 'GET'
        ? answerMySettingsRead(options.mySettings, response, options.event)
        : answerMySettingsChange(options.mySettings, request, response, options.event));
      return;
    }
    if (route.kind === 'my-themes-list') {
      void answerMyThemesList(options.mySettings, route.query, response, options.event);
      return;
    }
    if (route.kind === 'my-theme-get') {
      void answerMyThemeGet(options.mySettings, route.themeId, response, options.event);
      return;
    }
    if (route.kind === 'my-theme-write') {
      void answerMyThemeWrite(options.mySettings, route, request, response, options.event);
      return;
    }
    if (route.kind === 'account') {
      void answerAccountRead(route.cloud, response, (failure) =>
        options.event(
          { event: 'local-endpoint.account-read-failed', failure },
          'the local endpoint could not read who is signed in',
        ),
      );
      return;
    }
    if (route.kind === 'cloud-release') {
      void route.cloud.cloudRelease().then((verdict) => answerJson(response, verdict));
      return;
    }
    if (route.kind === 'forward') {
      route.cloud.forward({
        method: route.method,
        address: route.address,
        headers: request.headers,
        body: request,
        resendable: route.resendable,
        page: pageOf(response),
      });
      return;
    }
    const refusal =
      route.kind === 'bad-request'
        ? publicApiErrorEnvelope(
            'BAD_REQUEST',
            route.detail === undefined
              ? 'The request’s query does not fit this operation.'
              : `The request’s query does not fit this operation: ${route.detail}`,
          )
        : publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE);
    answer(response, refusal.status, { ...refusal.headers, ...ANSWER_GRANT }, refusal.body);
  });

  const streamListeners = new Set<(open: number) => void>();
  const events = createLocalEndpointEvents({
    streamsChanged: (open) => {
      for (const listener of streamListeners) listener(open);
    },
  });
  const stopAccountEvents = options.cloud?.onAccountChange(() =>
    events.send(LOCAL_ENDPOINT_EVENT_TYPES.accountChanged),
  );

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const destroy = () => socket.destroy();
    socket.on('error', destroy);
    const admission = admitLocalEndpointUpgrade({ headers: request.headers }, launch);
    if (admission.kind === 'refused') {
      refused(admission, true);
      refuseUpgrade(socket, admission.status);
      return;
    }
    const route = upgradeRouteOf(request.url, options.cloud);
    if (route.kind === 'not-found') {
      refuseUpgrade(socket, 404);
      return;
    }
    socket.off('error', destroy);
    if (route.kind === 'events') {
      events.open(request, socket, head);
      return;
    }
    route.cloud.relay({
      request,
      socket,
      head,
      address: route.address,
      record: (line) => options.event(line, RELAYED_SOCKET_MESSAGES[line.event]),
    });
  });

  return {
    value: {
      origin: `https://${LOCAL_ENDPOINT_HOST}:${launch.port}`,
      capability: launch.capability,
      fingerprint256: certificateFingerprint256(certificate.certificatePem),
      offersStartAtLogin: options.startAtLogin !== undefined,
    },
    sendEvent: (type) => events.send(type),
    onEventStreamsChanged: (listener) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    close: async () => {
      ending = true;
      stopAccountEvents?.();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      const destroyConnections = () => {
        for (const socket of connections) socket.destroy();
      };
      let lastChance: ReturnType<typeof setTimeout> | undefined;
      const grace = setTimeout(() => {
        const answering = new Set<AnsweringSession>();
        for (const [call, session] of callsInFlight) {
          if (session !== undefined && !session.destroyed) answering.add(session);
          call.abort();
        }
        for (const response of deletions.values()) {
          const session = response.stream?.session;
          if (session !== undefined && !session.destroyed) answering.add(session);
          answerUnknownDelete(response);
        }
        lastChance = setTimeout(destroyConnections, LOCAL_ENDPOINT_CLOSE_GRACE_MS);
        void Promise.all(
          [...answering].map(
            (session) => new Promise<void>((resolve) => session.once('close', () => resolve())),
          ),
        ).then(() => {
          clearTimeout(lastChance);
          setImmediate(destroyConnections);
        });
      }, LOCAL_ENDPOINT_CLOSE_GRACE_MS);
      await Promise.all([
        events.close(),
        options.cloud?.closeRelayedSockets(),
        closed,
        ...deletions.keys(),
      ]);
      clearTimeout(grace);
      clearTimeout(lastChance);
      options.cloud?.close();
    },
  };
}
