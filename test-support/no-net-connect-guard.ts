import type { ClientRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { type Dispatcher, getGlobalDispatcher } from 'undici';
import { isLoopbackHostname } from './no-net-connect-loopback';

export type FetchInit = RequestInit & { dispatcher?: Dispatcher };

export type DispatcherRequestInit = FetchInit & { dispatcher: Dispatcher };

type NetConnectBlock = (hostname: string) => Error;

export interface NetConnectGuardInstaller {
  readonly owner: symbol;
  readonly blockerForRequest: () => NetConnectBlock;
}

const INSTALLED = Symbol.for('ok.test.noNetConnect.installed');
const ORIGINAL = Symbol.for('ok.test.noNetConnect.original');

const UNVERIFIABLE_ORIGIN = '<unverifiable-origin>';

const SOCKETLESS_PROTOCOLS = new Set(['data:', 'blob:', 'file:']);

const blockedErrors = new WeakSet<Error>();

function blockHost(hostname: string, block: NetConnectBlock): never {
  throw recordedBlock(hostname, block);
}

function recordedBlock(hostname: string, block: NetConnectBlock): Error {
  const blocked = block(hostname);
  blockedErrors.add(blocked);
  return blocked;
}

function checkTarget(target: URL, block: NetConnectBlock): void {
  if (SOCKETLESS_PROTOCOLS.has(target.protocol) || isLoopbackHostname(target.hostname)) return;
  blockHost(target.hostname, block);
}

function checkDispatchOrigin(
  origin: Dispatcher.DispatchOptions['origin'],
  block: NetConnectBlock,
): void {
  if (origin instanceof URL) {
    checkTarget(origin, block);
    return;
  }
  if (typeof origin === 'string') {
    try {
      checkTarget(new URL(origin), block);
      return;
    } catch (error) {
      if (error instanceof Error && blockedErrors.has(error)) throw error;
    }
  }
  blockHost(UNVERIFIABLE_ORIGIN, block);
}

function resolveTarget(input: unknown): URL | null {
  const base = typeof globalThis.location?.href === 'string' ? globalThis.location.href : undefined;
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof (input as { url?: unknown })?.url === 'string'
          ? (input as { url: string }).url
          : null;
  if (raw === null) return null;
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
}

function isGuard(candidate: unknown): boolean {
  return typeof candidate === 'function' && Object.hasOwn(candidate, INSTALLED);
}

type AnyFunction = (...args: never[]) => unknown;

function isFunction(candidate: unknown): candidate is AnyFunction {
  return typeof candidate === 'function';
}

function isOwnGuard(candidate: AnyFunction, owner: symbol): boolean {
  return Reflect.get(candidate, INSTALLED) === owner;
}

function unguarded<Candidate extends AnyFunction>(candidate: Candidate): Candidate {
  const original: unknown = Reflect.get(candidate, ORIGINAL);
  return isGuard(candidate) && isFunction(original) ? (original as Candidate) : candidate;
}

function markGuard(guard: object, original: unknown, owner: symbol): void {
  Object.defineProperty(guard, INSTALLED, { value: owner });
  Object.defineProperty(guard, ORIGINAL, { value: original });
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function objectOrUndefined(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

interface NodeRequestArgs {
  leading: unknown[];
  options: object | undefined;
  trailing: unknown[];
  urlHostname: string | undefined;
}

function splitNodeRequestArgs(args: readonly unknown[]): NodeRequestArgs {
  const [input, ...afterInput] = args;
  const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : undefined;
  if (url === undefined) {
    return {
      leading: [],
      options: objectOrUndefined(input),
      trailing: afterInput,
      urlHostname: undefined,
    };
  }
  const [second, ...afterSecond] = afterInput;
  const options = objectOrUndefined(second);
  return {
    leading: [input],
    options,
    trailing: options === undefined ? afterInput : afterSecond,
    urlHostname: url.hostname,
  };
}

function nodeRequestHost({ options, urlHostname }: NodeRequestArgs): string {
  const merged: Record<string, unknown> = {
    ...(urlHostname === undefined ? {} : { hostname: urlHostname }),
    ...options,
  };
  return [merged.hostname, merged.host].find(nonEmptyString) ?? 'localhost';
}

function failingBeforeConnect(
  { leading, options, trailing }: NodeRequestArgs,
  blocked: Error,
): unknown[] {
  const createConnection = (_options: unknown, onCreate: (error: Error) => void): void =>
    onCreate(blocked);
  return [...leading, { ...options, agent: undefined, createConnection }, ...trailing];
}

const NODE_REQUEST_FUNCTIONS = ['request', 'get'] as const;

type NodeRequestModule = typeof import('node:http') | typeof import('node:https');

interface Replaced {
  readonly module: NodeRequestModule;
  readonly name: (typeof NODE_REQUEST_FUNCTIONS)[number];
  readonly guard: AnyFunction;
  readonly previous: AnyFunction;
}

function installNodeRequestGuards({
  owner,
  blockerForRequest,
}: NetConnectGuardInstaller): Replaced[] {
  const replaced: Replaced[] = [];
  for (const module of [
    process.getBuiltinModule('node:http'),
    process.getBuiltinModule('node:https'),
  ]) {
    for (const name of NODE_REQUEST_FUNCTIONS) {
      if (isOwnGuard(module[name], owner)) continue;
      const previous = module[name];
      const real = unguarded(previous);
      const guarded = function (this: unknown, ...args: unknown[]): ClientRequest {
        const request = splitNodeRequestArgs(args);
        const host = nodeRequestHost(request);
        if (isLoopbackHostname(host)) return Reflect.apply(real, this, args);
        const blocked = recordedBlock(host, blockerForRequest());
        return Reflect.apply(real, this, failingBeforeConnect(request, blocked));
      };
      markGuard(guarded, real, owner);
      module[name] = guarded;
      replaced.push({ module, name, guard: guarded, previous });
    }
  }
  if (replaced.length > 0) syncBuiltinESMExports();
  return replaced;
}

function installFetchGuard({
  owner,
  blockerForRequest,
}: NetConnectGuardInstaller):
  | { readonly guard: typeof fetch; readonly previous: typeof fetch }
  | undefined {
  const previous = globalThis.fetch;
  if (typeof previous !== 'function' || isOwnGuard(previous, owner)) return undefined;
  const realFetch = unguarded(previous);

  const guardedFetch = async (input: Parameters<typeof realFetch>[0], init?: FetchInit) => {
    const block = blockerForRequest();
    const target = resolveTarget(input);
    if (target !== null) checkTarget(target, block);
    const upstream = init?.dispatcher ?? getGlobalDispatcher();
    const dispatcher = upstream.compose((dispatch) => (options, handler) => {
      checkDispatchOrigin(options.origin, block);
      return dispatch(options, handler);
    });
    const guardedInit: FetchInit = { ...init, dispatcher };
    try {
      return await realFetch(input, guardedInit);
    } catch (error) {
      if (
        error instanceof Error &&
        error.cause instanceof Error &&
        blockedErrors.has(error.cause)
      ) {
        throw error.cause;
      }
      throw error;
    }
  };

  markGuard(guardedFetch, realFetch, owner);
  globalThis.fetch = guardedFetch;
  return { guard: guardedFetch, previous };
}

export function installNetConnectGuard(installer: NetConnectGuardInstaller): () => void {
  const replaced = installNodeRequestGuards(installer);
  const fetchGuard = installFetchGuard(installer);
  return () => {
    if (fetchGuard !== undefined) {
      if (globalThis.fetch !== fetchGuard.guard)
        throw new Error(
          'Something replaced fetch over the network guard and did not restore it before the guard was removed',
        );
      globalThis.fetch = fetchGuard.previous;
    }
    for (const { module, name, guard, previous } of replaced) {
      if (module[name] !== guard)
        throw new Error(
          `Something replaced ${name} over the network guard and did not restore it before the guard was removed`,
        );
      Reflect.set(module, name, previous);
    }
    if (replaced.length > 0) syncBuiltinESMExports();
  };
}
