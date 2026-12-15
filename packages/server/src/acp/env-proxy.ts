import { type Dispatcher, EnvHttpProxyAgent } from 'undici';
import type { PinoLogger } from '../logger.ts';

const PROXY_VARIABLES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'] as const;

export function envProxyDispatcher(log: Pick<PinoLogger, 'warn'>): Dispatcher | undefined {
  const mode = process.env.NODE_USE_ENV_PROXY;
  if (mode !== undefined && mode !== '1') return undefined;
  for (const variable of PROXY_VARIABLES) {
    const proxy = process.env[variable];
    if (!proxy) continue;
    const unusable = (reason: string) => {
      log.warn(
        { variable, reason },
        `[acp-proxy] ${variable} is not a usable proxy URL; connecting directly`,
      );
      return undefined;
    };
    const hasScheme = proxy.includes('://');
    if (hasScheme && !/^https?:\/\//i.test(proxy)) {
      return unusable('only http:// and https:// proxies are supported');
    }
    const proxyUrl = hasScheme ? proxy : `http://${proxy}`;
    try {
      return new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl });
    } catch (err) {
      return unusable(err instanceof Error ? err.message : 'unparseable');
    }
  }
  return undefined;
}

export function envProxyFetch(
  log: Pick<PinoLogger, 'warn'>,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  const dispatcher = envProxyDispatcher(log);
  if (dispatcher === undefined) return fetchImpl;
  return (input, init) => {
    const proxied: RequestInit & { dispatcher: Dispatcher } = { ...init, dispatcher };
    return fetchImpl(input, proxied);
  };
}
