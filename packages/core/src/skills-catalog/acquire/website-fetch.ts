import { lookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { LOOPBACK_VIA_SANDBOX_PROXY_ENV } from '../../cloud-token-client.ts';
import { classifyHost, isPublicUnicastIp } from '../../util/ip-classifier.ts';
import { SkillFetchError, WebsiteSkillPolicyError } from './errors.ts';

class WebsiteSkillAddressError extends SkillFetchError {}
class WebsiteSkillResolutionError extends SkillFetchError {}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) {
      callback(error, '', 4);
      return;
    }
    const [first] = addresses;
    if (!first) {
      callback(
        new WebsiteSkillResolutionError(
          `Website skill host returned no DNS addresses: ${hostname}`,
        ),
        '',
        4,
      );
      return;
    }
    if (addresses.some(({ address }) => !isPublicUnicastIp(address))) {
      callback(
        new WebsiteSkillAddressError(
          `Website skill host must resolve only to public addresses: ${hostname}`,
        ),
        '',
        4,
      );
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

const publicDispatcher = new Agent({ connect: { lookup: publicLookup }, maxOrigins: 64 });

function usesEnvironmentProxy(target: URL): boolean {
  if (
    process.env.NODE_USE_ENV_PROXY !== '1' &&
    !process.execArgv.includes('--use-env-proxy') &&
    !/(?:^|[\s"'])--use-env-proxy(?=$|[\s"'])/.test(process.env.NODE_OPTIONS ?? '')
  )
    return false;
  const httpProxy = process.env.http_proxy ?? process.env.HTTP_PROXY;
  const httpsProxy = process.env.https_proxy ?? process.env.HTTPS_PROXY;
  const proxy = target.protocol === 'https:' ? httpsProxy || httpProxy : httpProxy;
  if (!proxy) return false;
  const noProxy = process.env.no_proxy ?? process.env.NO_PROXY ?? '';
  if (noProxy === '*') return false;
  const hostname = target.hostname.toLowerCase();
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  return !noProxy.split(/[,\s]/).some((entry) => {
    if (!entry) return false;
    const parsed = entry.match(/^(.+):(\d+)$/);
    if (parsed && Number(parsed[2]) !== port) return false;
    const host = (parsed?.[1] ?? entry).replace(/^\*?\./, '').toLowerCase();
    return hostname === host || hostname.endsWith(`.${host}`);
  });
}

function agentSandboxRoutesAllTraffic(): boolean {
  return (
    !!process.env[LOOPBACK_VIA_SANDBOX_PROXY_ENV] && !(process.env.no_proxy ?? process.env.NO_PROXY)
  );
}

export const fetchWebsiteSkill: typeof fetch = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  const host = classifyHost(target.hostname);
  if (host.kind === 'ip-literal' && !host.allowed) {
    throw new WebsiteSkillPolicyError(
      `Website skills require public addresses: ${target.hostname}`,
    );
  }
  if (usesEnvironmentProxy(target)) {
    throw new WebsiteSkillPolicyError(
      agentSandboxRoutesAllTraffic()
        ? `Website skill imports need direct public-address access, and this agent sandbox sends every connection through its own proxy. Allow this command to run outside the agent's sandbox and retry, or import ${target.hostname} from Skills in the OpenKnowledge app.`
        : `Website skill imports need direct public-address access, so they cannot use the environment proxy configured where OpenKnowledge runs. Where network policy permits, NO_PROXY in that environment can exclude ${target.hostname}.`,
    );
  }
  const requestInit = { ...init, dispatcher: publicDispatcher };
  return globalThis.fetch(input, requestInit).catch((error: unknown) => {
    if (error instanceof TypeError && error.cause instanceof WebsiteSkillAddressError) {
      throw new WebsiteSkillPolicyError(error.cause.message);
    }
    if (error instanceof TypeError && error.cause instanceof WebsiteSkillResolutionError) {
      throw new SkillFetchError(error.cause.message);
    }
    throw error;
  });
};
