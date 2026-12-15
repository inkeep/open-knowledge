import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import {
  PlaywrightBrowserProvider,
  type PlaywrightProviderOptions,
} from '@vitest/browser-playwright';
import type { BrowserContext } from 'playwright';
import { parseSync, type ViteDevServer } from 'vite';
import type { BrowserModuleMocker, BrowserProviderOption, TestProject } from 'vitest/node';

type MockedModule = Parameters<BrowserModuleMocker['register']>[1];
type ManualMockedModule = Extract<MockedModule, { type: 'manual' }>;
type RouteHandler = Parameters<BrowserContext['route']>[1];
type RouteMatcher = Parameters<BrowserContext['route']>[0];
type UrlPredicate = (url: URL) => boolean;

const CAUSE_DEPTH = 8;

type ErrorLike = { message?: unknown; cause?: unknown };

function errorChain(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && messages.length < CAUSE_DEPTH) {
    const { message, cause } = (typeof current === 'object' ? current : {}) as ErrorLike;
    messages.push(typeof message === 'string' ? message : String(current));
    current = cause;
  }
  return messages.join(' <- caused by: ');
}

const REJECTED_BINDING = '__okRejectedMockBinding';

function rejectedMockModuleSource(
  pathname: string,
  exportNames: ReadonlySet<string>,
  error: unknown,
): string {
  const message = `vi.mock factory for ${pathname} rejected: ${errorChain(error)}`;
  const exported = [...exportNames]
    .map((name) => `${REJECTED_BINDING} as ${JSON.stringify(name)}`)
    .join(', ');
  return [
    `throw new Error(${JSON.stringify(message)});`,
    `let ${REJECTED_BINDING};`,
    `export { ${exported} };`,
    '',
  ].join('\n');
}

function answerRejectedFactories(handler: RouteHandler, vite: ViteDevServer): RouteHandler {
  return async (route, request) => {
    try {
      return await handler(route, request);
    } catch (error) {
      const { pathname } = new URL(request.url());
      await route.fulfill({
        headers: moduleResponseHeaders(vite),
        body: rejectedMockModuleSource(pathname, await moduleExportNames(vite, pathname), error),
      });
    }
  };
}

const guardedContexts = new WeakSet<BrowserContext>();
const registeringModulePath = new AsyncLocalStorage<string>();

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function modulePathMatcher(pathname: string): RegExp {
  return new RegExp(`^[a-z]+://[^/]+${escapeRegExp(pathname)}(?:[?#]|$)`);
}

function narrowToModulePath(
  predicate: UrlPredicate,
  handler: RouteHandler,
): { matcher: RouteMatcher; handler: RouteHandler } {
  const pathname = registeringModulePath.getStore();
  if (pathname === undefined) return { matcher: predicate, handler };
  return {
    matcher: modulePathMatcher(pathname),
    handler: (route, request) =>
      predicate(new URL(request.url())) ? handler(route, request) : route.fallback(),
  };
}

function guardMockRoutes(context: BrowserContext, vite: ViteDevServer): void {
  if (guardedContexts.has(context)) return;
  guardedContexts.add(context);
  const route = context.route.bind(context);
  const unroute = context.unroute.bind(context);
  const narrowed = new Map<UrlPredicate, { matcher: RouteMatcher; handler: RouteHandler }>();
  context.route = (url, handler, options) => {
    const guarded = answerRejectedFactories(handler, vite);
    if (typeof url !== 'function') return route(url, guarded, options);
    const registered = narrowToModulePath(url, guarded);
    if (registered.matcher !== url) narrowed.set(url, registered);
    return route(registered.matcher, registered.handler, options);
  };
  context.unroute = (url, handler) => {
    if (typeof url !== 'function') return unroute(url, handler);
    const registered = narrowed.get(url);
    if (registered === undefined) return unroute(url, handler);
    narrowed.delete(url);
    return unroute(registered.matcher, registered.handler);
  };
}

async function moduleExportNames(
  vite: ViteDevServer,
  url: string,
  seen: Set<string> = new Set(),
): Promise<Set<string>> {
  const names = new Set<string>();
  if (seen.has(url)) return names;
  seen.add(url);
  const transformed = await vite.environments.client.transformRequest(url);
  if (transformed === null) return names;
  const { module } = parseSync('module.js', transformed.code, { lang: 'js', sourceType: 'module' });
  for (const { entries } of module.staticExports) {
    for (const { exportName, importName, moduleRequest } of entries) {
      if (exportName.kind === 'Default') names.add('default');
      if (exportName.kind === 'Name' && exportName.name !== null) names.add(exportName.name);
      if (exportName.kind === 'None' && importName.kind === 'AllButDefault' && moduleRequest) {
        for (const reexported of await moduleExportNames(vite, moduleRequest.value, seen)) {
          if (reexported !== 'default') names.add(reexported);
        }
      }
    }
  }
  return names;
}

function completeFactoryExports(vite: ViteDevServer, module: ManualMockedModule): void {
  const resolve = module.resolve.bind(module);
  module.resolve = async () => {
    const exports = await resolve();
    const missing = [...(await moduleExportNames(vite, module.url))].filter(
      (name) => !Object.hasOwn(exports, name),
    );
    return { ...Object.fromEntries(missing.map((name) => [name, undefined])), ...exports };
  };
}

function viteOf(project: TestProject): ViteDevServer {
  const vite = project.browser?.vite;
  if (vite === undefined) throw new Error(`${project.name} has no browser Vite server`);
  return vite;
}

function moduleResponseHeaders(vite: ViteDevServer): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/javascript' };
  for (const [name, value] of Object.entries(vite.config.server.headers ?? {})) {
    headers[name] = String(value);
  }
  return headers;
}

const COMMAND_OBSERVATION_MS = 5_000;

type PendingCommand = {
  id: number;
  command: string;
  file: string | null;
  sessionId: string;
  timeoutMs: number | null;
  startedMs: number;
  reported: boolean;
};

function observeBrowserCommands(project: TestProject, provider: PlaywrightBrowserProvider): void {
  const browser = project.browser;
  if (browser === undefined) throw new Error(`${project.name} has no browser command dispatcher`);
  const trigger = browser.triggerCommand;
  const dispatch = trigger.bind(browser);
  const close = provider.close;
  const pending = new Map<number, PendingCommand>();
  let sequence = 0;
  let active = true;
  let sampling = true;
  let sampledMs = performance.now();
  let diagnosticFailures = 0;

  function snapshot(command: PendingCommand, now: number) {
    return {
      id: command.id,
      command: command.command,
      file: command.file,
      sessionId: command.sessionId,
      timeoutMs: command.timeoutMs,
      wait: 'provider-result',
      elapsedMs: now - command.startedMs,
    };
  }

  function report(observation: Record<string, unknown>): void {
    try {
      project.vitest.logger.warn(
        `[browser-command] ${JSON.stringify({
          ...observation,
          ...('error' in observation ? { error: errorChain(observation.error) } : {}),
          ...(diagnosticFailures > 0 ? { diagnosticFailures } : {}),
        })}`,
      );
      diagnosticFailures = 0;
    } catch {
      diagnosticFailures++;
    }
  }

  function observeDelay(now: number): void {
    const expectedSampleMs = sampledMs + COMMAND_OBSERVATION_MS;
    const delayMs = now - expectedSampleMs;
    if (!sampling || pending.size === 0 || delayMs < COMMAND_OBSERVATION_MS) return;
    sampledMs = now;
    report({
      event: 'coordinator-delayed',
      method: 'timer-drift',
      expectedSampleMs,
      observedMs: now,
      delayMs,
      pending: [...pending.values()].map((command) => snapshot(command, now)),
    });
    for (const command of pending.values()) command.reported = true;
  }

  function flush(teardown = false): void {
    const now = performance.now();
    observeDelay(now);
    sampledMs = now;
    for (const command of pending.values()) {
      if (teardown || (!command.reported && now - command.startedMs >= COMMAND_OBSERVATION_MS)) {
        command.reported = true;
        report({
          event: teardown ? 'command-pending-at-close' : 'command-pending',
          ...snapshot(command, now),
        });
      }
    }
  }

  function finish(
    command: PendingCommand,
    outcome: 'fulfilled' | 'returned' | 'rejected' | 'threw',
    error?: unknown,
  ): void {
    if (!active) return;
    observeDelay(performance.now());
    pending.delete(command.id);
    if (command.reported || outcome === 'rejected' || outcome === 'threw') {
      report({
        event: 'command-settled',
        ...snapshot(command, performance.now()),
        outcome,
        ...(outcome === 'rejected' || outcome === 'threw' ? { error } : {}),
      });
    }
  }

  browser.triggerCommand = (name, context, ...args) => {
    const options: unknown = args.at(-1);
    const command: PendingCommand = {
      id: ++sequence,
      command: name,
      file: context.testPath ?? null,
      sessionId: context.sessionId,
      timeoutMs:
        typeof options === 'object' &&
        options !== null &&
        'timeout' in options &&
        typeof options.timeout === 'number'
          ? options.timeout
          : null,
      startedMs: performance.now(),
      reported: false,
    };
    if (pending.size === 0) sampledMs = command.startedMs;
    pending.set(command.id, command);
    try {
      const result = dispatch(name, context, ...args);
      if (types.isPromise(result)) {
        void Promise.prototype.then.call(
          result,
          () => finish(command, 'fulfilled'),
          (error: unknown) => finish(command, 'rejected', error),
        );
      } else {
        finish(command, 'returned');
      }
      return result;
    } catch (error) {
      finish(command, 'threw', error);
      throw error;
    }
  };
  const timer = setInterval(flush, COMMAND_OBSERVATION_MS);
  timer.unref();
  provider.close = async () => {
    flush(true);
    sampling = false;
    clearInterval(timer);
    try {
      return await close.call(provider);
    } finally {
      active = false;
      pending.clear();
      browser.triggerCommand = trigger;
      provider.close = close;
    }
  };
}

export function withMockContracts(
  base: BrowserProviderOption<PlaywrightProviderOptions>,
): BrowserProviderOption<PlaywrightProviderOptions> {
  return {
    ...base,
    providerFactory(project) {
      const provider = base.providerFactory(project);
      if (!(provider instanceof PlaywrightBrowserProvider)) {
        throw new Error('withMockContracts wraps only the Playwright provider');
      }
      const register = provider.mocker.register;
      provider.mocker.register = async (sessionId, module) => {
        const vite = viteOf(project);
        guardMockRoutes(provider.getPage(sessionId).context(), vite);
        if (module.type === 'manual') completeFactoryExports(vite, module);
        return registeringModulePath.run(new URL(module.url, 'http://localhost').pathname, () =>
          register(sessionId, module),
        );
      };
      observeBrowserCommands(project, provider);
      return provider;
    },
  };
}
