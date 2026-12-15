import type {
  BackgroundHostStatus,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  isLocalEndpointRelayPath,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX,
  LOCAL_ENDPOINT_CLOSE_CODES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  type LocalEndpointClient,
  type LocalEndpointCloseCode,
  type LocalEndpointEvent,
  type LocalEndpointState,
  LocalSettingsThemeDeleteInputSchema,
  LocalSettingsThemeUpdateSchema,
  localEndpointContract,
} from '@inkeep/openknowledge-core/local-api';
import {
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
  listPublicApiProcedures,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
  type PublicApiClient,
  type PublicApiProcedure,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { savedThemeSchemeAnswer } from '@inkeep/openknowledge-core/schemas/api';
import {
  createSettingsService,
  DEVICE_BRAIN_SETTINGS,
  DEVICE_SETTINGS,
} from '@inkeep/openknowledge-core/settings';
import { deriveSavedThemeName } from '@inkeep/openknowledge-core/theme/theme-plugins';
import type { StorageUsage, UploadPartResponse } from '@inkeep/openknowledge-core/uploads';
import {
  type LocalSettingsThemeResource,
  type SettingsTheme,
  SettingsThemeCreateSchema,
} from '@inkeep/openknowledge-core/user-settings-api';
import { localEndpointStateAnswer } from '@inkeep/openknowledge-server/local-endpoint-answer';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { onTestFinished } from 'vitest';
import { memorySettingsStore } from '../../../../../server/src/public-api/settings-store-contract.test-helper';
import type {
  DesktopClientsInputs,
  LocalEndpointAddress,
  LocalEndpointFetch,
  LocalEndpointRead,
} from './desktop-clients';
import { personalSettingsStandIn } from './personal-settings-stand-in.test-helper';

type OperationPath<Client> = {
  [Key in keyof Client & string]: Client[Key] extends (...args: never[]) => unknown
    ? Key
    : `${Key}.${OperationPath<Client[Key]>}`;
}[keyof Client & string];

type OperationAt<Client, Path extends string> = Path extends `${infer Head}.${infer Rest}`
  ? Head extends keyof Client
    ? OperationAt<Client[Head], Rest>
    : never
  : Path extends keyof Client
    ? Client[Path]
    : never;

type AnswerAt<Client, Path extends string> = Awaited<
  ReturnType<Extract<OperationAt<Client, Path>, (...args: never[]) => unknown>>
>;

export type LocalEndpointOperation = OperationPath<LocalEndpointClient>;

export type CloudOperation = OperationPath<PublicApiClient>;

export interface UploadRouteAnswers {
  readonly usage: StorageUsage;
  readonly part: UploadPartResponse;
}

export type StandInHandler<Output> = (
  request: Request,
) => Output | Response | Promise<Output | Response>;

export interface StandInRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly credentials: RequestCredentials | undefined;
  readonly keepalive: boolean | undefined;
}

export interface StandInConnection {
  readonly url: URL;
  readonly protocols: readonly string[];
  readonly state: 'connecting' | 'open' | 'refused' | 'closed';
}

export type StandInFrame = string | Uint8Array;

export interface StandInClose {
  readonly code: number;
  readonly reason: string;
}

export interface StandInRelay {
  readonly url: URL;
  readonly protocols: readonly string[];
  readonly received: readonly StandInFrame[];
  readonly closedByPage: StandInClose | undefined;
  join(): void;
  send(frame: StandInFrame): void;
  closeFromEndpoint(code: LocalEndpointCloseCode): void;
  closeFromCloud(code: number, reason?: string): void;
}

export type StandInBackgroundHost = Pick<
  NonNullable<OkDesktopBridge['cloud']['backgroundHost']>,
  'status' | 'onStatus' | 'iconPlace' | 'addresses'
>;

export interface LocalEndpointStandInInputs {
  readonly endpoint: DesktopClientsInputs['endpoint'];
  readonly fetch: DesktopClientsInputs['fetch'];
  readonly WebSocket: typeof WebSocket;
  readonly relaySocket: typeof WebSocket;
  readonly backgroundHost: StandInBackgroundHost;
}

export interface LocalEndpointStandIn {
  readonly personalSettings: ReturnType<typeof personalSettingsStandIn>;
  readonly personalThemes: ReturnType<typeof personalThemesStandIn>;
  readonly inputs: LocalEndpointStandInInputs;
  readonly address: LocalEndpointAddress | undefined;
  readonly requests: readonly StandInRequest[];
  readonly connections: readonly StandInConnection[];
  serve(options?: { readonly offersStartAtLogin?: boolean }): LocalEndpointAddress;
  holdNoneYet(): void;
  becomeUnavailable(): void;
  answerLocal<Path extends LocalEndpointOperation>(
    operation: Path,
    handler: StandInHandler<AnswerAt<LocalEndpointClient, Path>>,
  ): void;
  answerCloud<Path extends CloudOperation>(
    operation: Path,
    handler: StandInHandler<AnswerAt<PublicApiClient, Path>>,
  ): void;
  answerUpload<Route extends keyof UploadRouteAnswers>(
    route: Route,
    handler: StandInHandler<UploadRouteAnswers[Route]>,
  ): void;
  answerRelay(handler: (relay: StandInRelay) => void): void;
  stateAnswer(state: LocalEndpointState): Response;
  sendEvent(type: LocalEndpointEvent['type']): void;
  dropEvents(): void;
  setBackgroundHostStatus(status: BackgroundHostStatus): void;
  finish(): void;
}

interface StandInRoute {
  readonly key: string;
  readonly operationId: string;
  readonly method: string;
  readonly template: readonly (string | null)[];
  readonly literalSegments: number;
  readonly successStatus: number;
  readonly detailed: boolean;
}

function templateOf(path: string): readonly (string | null)[] {
  return path
    .split('/')
    .map((segment) => (segment.startsWith('{') && segment.endsWith('}') ? null : segment));
}

function routeOf(surface: 'local' | 'cloud', { path, route }: PublicApiProcedure): StandInRoute {
  const template = templateOf(route.path);
  return {
    key: `${surface}:${path.join('.')}`,
    operationId: route.operationId,
    method: route.method,
    template,
    literalSegments: template.filter((segment) => segment !== null).length,
    successStatus: route.successStatus ?? 200,
    detailed: route.outputStructure === 'detailed',
  };
}

const UPLOAD_ROUTES = {
  usage: FILE_TRANSFER_UPLOAD_USAGE,
  part: FILE_TRANSFER_UPLOAD_PART,
} as const satisfies Record<keyof UploadRouteAnswers, { method: string; path: string }>;

function uploadRouteOf(name: keyof UploadRouteAnswers): StandInRoute {
  const { method, path } = UPLOAD_ROUTES[name];
  const template = templateOf(path);
  return {
    key: `upload:${name}`,
    operationId: `the published upload route ${method.toUpperCase()} ${path}`,
    method: method.toUpperCase(),
    template,
    literalSegments: template.filter((segment) => segment !== null).length,
    successStatus: 200,
    detailed: false,
  };
}

const WORKSPACE_BRAIN_ROUTE = /^\/v1\/workspaces\/[^/]+(?<brainRoute>\/brains\/[^/]+\/.+)$/;

let endpointRoutes: readonly StandInRoute[] | undefined;

function routeFor(method: string, pathname: string): StandInRoute | undefined {
  endpointRoutes ??= [
    ...listPublicApiProcedures(localEndpointContract).map((p) => routeOf('local', p)),
    ...listPublicApiProcedures(publicApiContract).map((p) => routeOf('cloud', p)),
    uploadRouteOf('usage'),
    uploadRouteOf('part'),
  ];
  const segments = pathname.split('/');
  let found: StandInRoute | undefined;
  for (const candidate of endpointRoutes) {
    if (candidate.method !== method || candidate.template.length !== segments.length) continue;
    const fits = candidate.template.every((expected, index) =>
      expected === null ? segments[index] !== '' : segments[index] === expected,
    );
    if (fits && (found === undefined || candidate.literalSegments > found.literalSegments))
      found = candidate;
  }
  const workspaceMounted = WORKSPACE_BRAIN_ROUTE.exec(pathname)?.groups?.brainRoute;
  return (
    found ??
    (workspaceMounted === undefined ? undefined : routeFor(method, `/v1${workspaceMounted}`))
  );
}

export function standInAdmitsRequest(
  target: URL,
  headers: Headers,
  launch: LocalEndpointAddress,
): boolean {
  return (
    target.host === new URL(launch.origin).host &&
    headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER) === launch.capability
  );
}

export function standInAdmitsUpgrade(
  target: URL,
  protocols: readonly string[],
  launch: LocalEndpointAddress,
): boolean {
  const offered = protocols
    .find((protocol) => protocol.startsWith(LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX))
    ?.slice(LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX.length);
  return (
    target.host === new URL(launch.origin).host &&
    protocols.includes(LOCAL_ENDPOINT_RELAY_SUBPROTOCOL) &&
    offered === launch.capability
  );
}

function launchCapability(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function refusedByTheBrowser(): TypeError {
  return new TypeError('Failed to fetch');
}

const NO_CODE = 1005;

const DROPPED = 1006;

function frameOf(data: string | ArrayBufferLike | ArrayBufferView): StandInFrame {
  if (typeof data === 'string') return data;
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  return new Uint8Array(data).slice();
}

interface ServerSide {
  deliver(frame: StandInFrame): void;
  close(code: number, reason: string, wasClean: boolean): void;
}

interface PageSide {
  fromPage(frame: StandInFrame): void;
  pageClosed(close: StandInClose): void;
  stop(): void;
}

interface EventStream extends PageSide {
  deliver(message: string): void;
  drop(): void;
}

function onThisComputer({
  kind: _kind,
  updatedAt: _updatedAt,
  ...theme
}: SettingsTheme): LocalSettingsThemeResource {
  return theme;
}

function personalThemesStandIn() {
  const themes = new Map<string, SettingsTheme>();
  let version = 0;
  const etag = (id: string) => `"standin.${id}.${(++version).toString(16).padStart(64, '0')}"`;
  const refuse = (...args: Parameters<typeof publicApiErrorEnvelope>) => {
    const answer = publicApiErrorEnvelope(...args);
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  };
  const inTheCloud = {
    list: () => ({ items: [...themes.values()], unusable: [], nextCursor: null }),
    create: async (request: Request) => {
      const input = SettingsThemeCreateSchema.parse(await request.json());
      const derived = deriveSavedThemeName(input.name);
      if (!derived.ok) return refuse('BAD_REQUEST', 'Choose a valid name.');
      if (themes.has(derived.id))
        return refuse('CONFLICT', 'A theme with this name already exists');
      const createdAt = new Date().toISOString();
      const theme = {
        kind: 'theme' as const,
        schemaVersion: input.schemaVersion,
        id: derived.id,
        etag: etag(derived.id),
        scheme: savedThemeSchemeAnswer({ ...input.scheme, name: derived.name }),
        createdAt,
        updatedAt: createdAt,
      };
      themes.set(theme.id, theme);
      return theme;
    },
    update: async (request: Request) => {
      const body = LocalSettingsThemeUpdateSchema.omit({ themeId: true }).parse(
        await request.json(),
      );
      const input = LocalSettingsThemeUpdateSchema.parse({
        ...body,
        themeId: new URL(request.url).pathname.split('/').at(-1),
      });
      const current = themes.get(input.themeId);
      if (current === undefined) return refuse('NOT_FOUND', 'Theme not found');
      if (current.etag !== input.ifMatch)
        return refuse(
          'PRECONDITION_FAILED',
          'Theme changed; read it again.',
          { defined: true },
          { etag: current.etag },
        );
      const updated = {
        ...current,
        etag: etag(current.id),
        scheme: savedThemeSchemeAnswer(input.scheme),
        updatedAt: new Date().toISOString(),
      };
      themes.set(updated.id, updated);
      return updated;
    },
    delete: async (request: Request) => {
      const url = new URL(request.url);
      const { params, query } = LocalSettingsThemeDeleteInputSchema.parse({
        params: { themeId: url.pathname.split('/').at(-1) },
        query: Object.fromEntries(url.searchParams),
        body: (await request.text()) || undefined,
      });
      const current = themes.get(params.themeId);
      if (current === undefined) return refuse('NOT_FOUND', 'Theme not found');
      if (current.etag !== query.ifMatch)
        return refuse(
          'PRECONDITION_FAILED',
          'Theme changed; read it again.',
          { defined: true },
          { etag: current.etag },
        );
      themes.delete(current.id);
      return current;
    },
  };
  return {
    ...inTheCloud,
    list: () => {
      const listed = inTheCloud.list();
      return { ...listed, items: listed.items.map(onThisComputer) };
    },
    create: async (request: Request) => {
      const answer = await inTheCloud.create(request);
      return answer instanceof Response ? answer : onThisComputer(answer);
    },
    update: async (request: Request) => {
      const answer = await inTheCloud.update(request);
      return answer instanceof Response ? answer : onThisComputer(answer);
    },
    delete: async (request: Request) => {
      const answer = await inTheCloud.delete(request);
      return answer instanceof Response ? answer : { deleted: true as const };
    },
    inTheCloud,
  };
}

export function createLocalEndpointStandIn(): LocalEndpointStandIn {
  let port = 49_152 + Math.floor(Math.random() * 10_000);
  let read: LocalEndpointRead = { state: 'none-yet' };
  const readers = new Set<() => void>();
  const answers = new Map<string, StandInHandler<unknown>>();
  const device = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore({}),
  });
  const createBrainSettings = () =>
    createSettingsService({ settings: DEVICE_BRAIN_SETTINGS, store: memorySettingsStore({}) });
  const brainServices = new Map<string, ReturnType<typeof createBrainSettings>>();
  const brainSettings = (request: Request) => {
    const key = new URL(request.url).pathname.split('/').at(-2);
    if (!key) throw new Error('A brain settings request must name a brain.');
    let service = brainServices.get(key);
    if (!service) {
      service = createBrainSettings();
      brainServices.set(key, service);
    }
    return service;
  };
  answers.set('local:device.brains.settings.get', (request) =>
    brainSettings(request).read({ canChange: true }),
  );
  answers.set('local:device.brains.settings.update', async (request) => {
    const outcome = await brainSettings(request).change(await request.json());
    if (outcome.kind === 'stored' || outcome.kind === 'unchanged') return outcome.answer;
    const error = publicApiErrorEnvelope('BAD_REQUEST', 'Invalid brain settings change', {
      defined: true,
    });
    return new Response(error.body, { status: error.status, headers: error.headers });
  });
  answers.set('local:device.skills.list', () => ({ items: [], etag: null, hostAliases: {} }));
  answers.set('local:device.skills.detected.list', () => ({ items: [] }));
  answers.set('local:device.startAtLogin.get', () => ({ chosen: 'off', system: 'not_registered' }));
  answers.set('local:device.settings.get', () => device.read({ canChange: true }));
  answers.set('local:device.settings.update', async (request) => {
    const result = await device.change(await request.json());
    if (result.kind === 'stored' || result.kind === 'unchanged')
      return device.read({ canChange: true });
    const error = publicApiErrorEnvelope('BAD_REQUEST', 'Invalid device settings change', {
      defined: true,
    });
    return new Response(error.body, { status: error.status, headers: error.headers });
  });
  const rawSettings = personalSettingsStandIn();
  const personalThemes = personalThemesStandIn();
  const personalSettings = {
    ...rawSettings,
    read: async () => {
      const answer = await rawSettings.read();
      const ids = [
        answer.settings['appearance.colorThemeLight'].value,
        answer.settings['appearance.colorThemeDark'].value,
      ];
      return {
        ...answer,
        savedThemesInUse: personalThemes.list().items.filter(({ id }) => ids.includes(id)),
      };
    },
    change: async (request: Request) => {
      const answer = await rawSettings.change(request);
      return answer instanceof Response ? answer : personalSettings.read();
    },
  };
  answers.set('local:me.settings.get', personalSettings.read);
  answers.set('local:me.settings.update', personalSettings.change);
  answers.set('local:me.settings.themes.list', personalThemes.list);
  answers.set('local:me.settings.themes.create', personalThemes.create);
  answers.set('local:me.settings.themes.update', personalThemes.update);
  answers.set('local:me.settings.themes.delete', personalThemes.delete);
  const unanswered: string[] = [];
  const unansweredRelays: string[] = [];
  const requests: StandInRequest[] = [];
  const connections: {
    url: URL;
    protocols: readonly string[];
    state: StandInConnection['state'];
  }[] = [];
  const live = new Set<PageSide>();
  const eventStreams = new Set<EventStream>();
  let relayHandler: ((relay: StandInRelay) => void) | undefined;
  let backgroundHostStatus: BackgroundHostStatus | null = null;
  const backgroundHostListeners = new Set<(status: BackgroundHostStatus) => void>();

  const served = (): LocalEndpointAddress | undefined =>
    read.state === 'available' ? read.endpoint : undefined;

  const change = (next: LocalEndpointRead) => {
    for (const side of live) side.stop();
    read = next;
    for (const reader of readers) reader();
  };

  const eventStream = (server: ServerSide): EventStream => {
    const forget = () => {
      live.delete(stream);
      eventStreams.delete(stream);
    };
    const stream: EventStream = {
      fromPage: () => {},
      pageClosed: forget,
      stop: () => {
        forget();
        server.close(LOCAL_ENDPOINT_CLOSE_CODES.goingAway, '', true);
      },
      deliver: (message) => server.deliver(message),
      drop: () => {
        forget();
        server.close(DROPPED, '', false);
      },
    };
    eventStreams.add(stream);
    return stream;
  };

  const relaySide = (
    url: URL,
    protocols: readonly string[],
    server: ServerSide,
  ): { readonly side: PageSide; answer(): void } => {
    let state: 'opening' | 'joined' | 'ended' = 'opening';
    const held: StandInFrame[] = [];
    const received: StandInFrame[] = [];
    let closedByPage: StandInClose | undefined;
    const end = () => {
      state = 'ended';
      held.length = 0;
      live.delete(side);
    };
    const relay: StandInRelay = {
      url,
      protocols,
      received,
      get closedByPage() {
        return closedByPage;
      },
      join() {
        if (state !== 'opening') return;
        state = 'joined';
        server.deliver(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE);
        received.push(...held.splice(0));
      },
      send(frame) {
        if (state === 'opening')
          throw new Error(
            'The Cloud sends a relayed socket nothing before it joins. Call join() first.',
          );
        if (state === 'joined') server.deliver(frameOf(frame));
      },
      closeFromEndpoint(code) {
        if (state === 'ended') return;
        end();
        server.close(code, '', true);
      },
      closeFromCloud(code, reason = '') {
        if (state === 'opening')
          throw new Error(
            'Before the Cloud joins, only the endpoint closes a relayed socket: a Cloud refusal or failure reaches the page as closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.upstreamFailed).',
          );
        if (state === 'ended') return;
        end();
        if (code === DROPPED) server.close(DROPPED, '', false);
        else server.close(code, code === NO_CODE ? '' : reason, true);
      },
    };
    const side: PageSide = {
      fromPage(frame) {
        if (state === 'opening') held.push(frame);
        else if (state === 'joined') received.push(frame);
      },
      pageClosed(close) {
        if (state === 'ended') return;
        closedByPage = close;
        end();
      },
      stop: () => relay.closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.goingAway),
    };
    return {
      side,
      answer: () => {
        if (relayHandler === undefined) unansweredRelays.push(url.pathname);
        else relayHandler(relay);
      },
    };
  };

  class StandInSocket extends EventTarget implements WebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readonly url: string;
    readonly extensions = '';
    readonly bufferedAmount = 0;
    binaryType: BinaryType = 'blob';
    #readyState: WebSocket['readyState'] = StandInSocket.CONNECTING;
    #protocol = '';
    #pageSide: PageSide | undefined;
    readonly #connection: (typeof connections)[number];
    readonly #listening = new Set<string>();
    #onopen: ((this: WebSocket, event: Event) => unknown) | null = null;
    #onmessage: ((this: WebSocket, event: MessageEvent) => unknown) | null = null;
    #onerror: ((this: WebSocket, event: Event) => unknown) | null = null;
    #onclose: ((this: WebSocket, event: CloseEvent) => unknown) | null = null;

    constructor(url: string | URL, protocols: string | string[] = []) {
      super();
      const address = new URL(url);
      if (address.protocol === 'https:') address.protocol = 'wss:';
      if (address.protocol === 'http:') address.protocol = 'ws:';
      this.url = address.href;
      this.#connection = {
        url: address,
        protocols: typeof protocols === 'string' ? [protocols] : [...protocols],
        state: 'connecting',
      };
      connections.push(this.#connection);
      queueMicrotask(() => this.#connect());
    }

    get readyState(): WebSocket['readyState'] {
      return this.#readyState;
    }

    override addEventListener<Type extends keyof WebSocketEventMap>(
      type: Type,
      listener: (this: WebSocket, event: WebSocketEventMap[Type]) => unknown,
      options?: boolean | AddEventListenerOptions,
    ): void;
    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void;
    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      super.addEventListener(type, listener, options);
    }

    override removeEventListener<Type extends keyof WebSocketEventMap>(
      type: Type,
      listener: (this: WebSocket, event: WebSocketEventMap[Type]) => unknown,
      options?: boolean | EventListenerOptions,
    ): void;
    override removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ): void;
    override removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ): void {
      super.removeEventListener(type, listener, options);
    }

    get protocol(): string {
      return this.#protocol;
    }

    get onopen() {
      return this.#onopen;
    }

    set onopen(handler: ((this: WebSocket, event: Event) => unknown) | null) {
      this.#onopen = handler;
      this.#listen('open', (event) => this.#onopen?.call(this, event));
    }

    get onmessage() {
      return this.#onmessage;
    }

    set onmessage(handler: ((this: WebSocket, event: MessageEvent) => unknown) | null) {
      this.#onmessage = handler;
      this.#listen('message', (event) => {
        if (event instanceof MessageEvent) this.#onmessage?.call(this, event);
      });
    }

    get onerror() {
      return this.#onerror;
    }

    set onerror(handler: ((this: WebSocket, event: Event) => unknown) | null) {
      this.#onerror = handler;
      this.#listen('error', (event) => this.#onerror?.call(this, event));
    }

    get onclose() {
      return this.#onclose;
    }

    set onclose(handler: ((this: WebSocket, event: CloseEvent) => unknown) | null) {
      this.#onclose = handler;
      this.#listen('close', (event) => {
        if (event instanceof CloseEvent) this.#onclose?.call(this, event);
      });
    }

    send(data: Parameters<WebSocket['send']>[0]): void {
      if (this.#readyState === StandInSocket.CONNECTING)
        throw new DOMException(
          "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.",
          'InvalidStateError',
        );
      if (data instanceof Blob)
        throw new TypeError(
          'The local endpoint stand-in carries no Blob frames. Send a string, an ArrayBuffer or a typed array.',
        );
      if (this.#readyState === StandInSocket.OPEN) this.#pageSide?.fromPage(frameOf(data));
    }

    close(code?: number, reason?: string): void {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999))
        throw new DOMException(
          `Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
          'InvalidAccessError',
        );
      if (this.#readyState === StandInSocket.CONNECTING) {
        this.#readyState = StandInSocket.CLOSING;
        queueMicrotask(() => this.#fail('closed'));
        return;
      }
      if (this.#readyState !== StandInSocket.OPEN) return;
      this.#readyState = StandInSocket.CLOSING;
      const sent = { code: code ?? NO_CODE, reason: reason ?? '' };
      this.#pageSide?.pageClosed(sent);
      queueMicrotask(() => this.#closed(sent.code, sent.reason, true));
    }

    #listen(type: string, listener: (event: Event) => void): void {
      if (this.#listening.has(type)) return;
      this.#listening.add(type);
      this.addEventListener(type, listener);
    }

    #connect(): void {
      if (this.#readyState !== StandInSocket.CONNECTING) return;
      const { url, protocols } = this.#connection;
      const launch = served();
      const admitted =
        launch !== undefined &&
        url.protocol === 'wss:' &&
        standInAdmitsUpgrade(url, protocols, launch);
      const route = !admitted
        ? undefined
        : url.pathname === LOCAL_ENDPOINT_EVENTS_PATH
          ? 'events'
          : isLocalEndpointRelayPath(url.pathname)
            ? 'relay'
            : undefined;
      if (route === undefined) {
        this.#fail('refused');
        return;
      }
      const server: ServerSide = {
        deliver: (frame) =>
          queueMicrotask(() => {
            if (this.#readyState !== StandInSocket.OPEN) return;
            this.dispatchEvent(new MessageEvent('message', { data: this.#payload(frame) }));
          }),
        close: (code, reason, wasClean) =>
          queueMicrotask(() => {
            if (this.#readyState === StandInSocket.OPEN) this.#closed(code, reason, wasClean);
          }),
      };
      const opened =
        route === 'events'
          ? { side: eventStream(server), answer: () => {} }
          : relaySide(url, protocols, server);
      this.#pageSide = opened.side;
      live.add(opened.side);
      this.#readyState = StandInSocket.OPEN;
      this.#protocol = LOCAL_ENDPOINT_RELAY_SUBPROTOCOL;
      this.#connection.state = 'open';
      this.dispatchEvent(new Event('open'));
      opened.answer();
    }

    #payload(frame: StandInFrame): string | ArrayBuffer | Blob {
      if (typeof frame === 'string') return frame;
      const bytes = Uint8Array.from(frame);
      return this.binaryType === 'arraybuffer' ? bytes.buffer : new Blob([bytes]);
    }

    #closed(code: number, reason: string, wasClean: boolean): void {
      this.#readyState = StandInSocket.CLOSED;
      this.#connection.state = 'closed';
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }));
    }

    #fail(state: 'refused' | 'closed'): void {
      this.#readyState = StandInSocket.CLOSED;
      this.#connection.state = state;
      this.dispatchEvent(new Event('error'));
      this.dispatchEvent(new CloseEvent('close', { code: DROPPED, reason: '', wasClean: false }));
    }
  }

  const fetch: LocalEndpointFetch = async (url, init) => {
    const target = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    requests.push({
      method,
      url: target,
      headers,
      credentials: init.credentials,
      keepalive: init.keepalive,
    });
    const launch = served();
    if (launch === undefined || !standInAdmitsRequest(target, headers, launch))
      throw refusedByTheBrowser();
    if (init.credentials === 'include') throw refusedByTheBrowser();
    const route = routeFor(method, target.pathname);
    if (route === undefined) {
      const notFound = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE);
      return new Response(notFound.body, { status: notFound.status, headers: notFound.headers });
    }
    const handler = answers.get(route.key);
    if (handler === undefined) {
      unanswered.push(`${method} ${target.pathname} (${route.operationId})`);
      return Response.json(
        {
          defined: false,
          code: 'NOT_IMPLEMENTED',
          status: 501,
          message: `The local endpoint stand-in has no answer for ${route.operationId}.`,
        },
        { status: 501 },
      );
    }
    const answer = await handler(new Request(target, { method, headers, body: init.body ?? null }));
    if (answer instanceof Response) return answer;
    if (route.detailed) {
      const { status, headers, body } = answer as {
        readonly status: number;
        readonly headers?: Record<string, string>;
        readonly body?: unknown;
      };
      return body === undefined
        ? new Response(null, { status, headers })
        : Response.json(body, { status, headers });
    }
    return answer === undefined
      ? new Response(null, { status: route.successStatus })
      : Response.json(answer, { status: route.successStatus });
  };

  const serve = ({ offersStartAtLogin = true } = {}): LocalEndpointAddress => {
    port += 1;
    const endpoint = {
      origin: `https://${LOCAL_ENDPOINT_HOST}:${port}`,
      capability: launchCapability(),
      offersStartAtLogin,
    };
    change({ state: 'available', endpoint });
    return endpoint;
  };

  const finish = () => {
    change({ state: 'unavailable' });
    const failures = [
      ...(unanswered.length === 0
        ? []
        : [
            `While this test ran, the page requested ${unanswered.join(', ')}, which no answer given to the local endpoint stand-in covers, so each got 501. Answer each operation with answerLocal, answerCloud or answerUpload before the page requests it.`,
          ]),
      ...(unansweredRelays.length === 0
        ? []
        : [
            `While this test ran, the page opened ${unansweredRelays.length === 1 ? 'a relayed socket' : 'relayed sockets'} at ${unansweredRelays.join(', ')}, which no answer given to the local endpoint stand-in covers, so the Cloud never joined. Answer relayed sockets with answerRelay before the page opens one.`,
          ]),
    ];
    unanswered.length = 0;
    unansweredRelays.length = 0;
    if (failures.length > 0) throw new Error(failures.join(' '));
  };

  serve();

  onTestFinished(() => finish());

  return {
    personalSettings,
    personalThemes,
    inputs: {
      endpoint: {
        current: () => read,
        subscribe(listener) {
          readers.add(listener);
          return () => {
            readers.delete(listener);
          };
        },
      },
      fetch,
      WebSocket: StandInSocket,
      relaySocket: StandInSocket,
      backgroundHost: {
        iconPlace: async () => 'menu-bar',
        addresses: async () => null,
        status: async () => backgroundHostStatus,
        onStatus(listener) {
          const heard = (status: BackgroundHostStatus) => listener(status);
          backgroundHostListeners.add(heard);
          return () => {
            backgroundHostListeners.delete(heard);
          };
        },
      },
    },
    get address() {
      return served();
    },
    requests,
    connections,
    serve,
    holdNoneYet: () => change({ state: 'none-yet' }),
    becomeUnavailable: () => change({ state: 'unavailable' }),
    answerLocal(operation, handler) {
      answers.set(`local:${operation}`, handler);
    },
    answerCloud(operation, handler) {
      answers.set(`cloud:${operation}`, handler);
    },
    answerUpload(route, handler) {
      answers.set(`upload:${route}`, handler);
    },
    answerRelay(handler) {
      relayHandler = handler;
    },
    stateAnswer(state) {
      const answer = localEndpointStateAnswer(state);
      return new Response(answer.body, { status: answer.status, headers: answer.headers });
    },
    sendEvent(type) {
      const message = JSON.stringify({ type } satisfies LocalEndpointEvent);
      for (const stream of eventStreams) stream.deliver(message);
    },
    dropEvents() {
      for (const stream of eventStreams) stream.drop();
    },
    finish,
    setBackgroundHostStatus(status) {
      backgroundHostStatus = status;
      for (const listener of backgroundHostListeners)
        queueMicrotask(() => {
          if (backgroundHostListeners.has(listener)) listener(status);
        });
    },
  };
}
