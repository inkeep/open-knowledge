import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { readDesktopBuild, readOssServeBuild } from '@inkeep/openknowledge-core/brain-discovery';
import {
  DESKTOP_PRODUCTS,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import type { DesktopBuild } from '@inkeep/openknowledge-core/desktop-build';
import type { GatewayExpectation } from '@inkeep/openknowledge-core/server';
import type { HostKind } from '../background-host/host/run-host.ts';

export function packagedAppRoot(cliEntry: string): string | null {
  let dir = dirname(cliEntry);
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, 'app.asar'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function ossBuildFor(cliEntry: string) {
  const resources = packagedAppRoot(cliEntry);
  if (resources !== null) return readDesktopBuild(resources, 'oss');
  const cli = dirname(dirname(cliEntry));
  if (
    basename(cli) !== 'cli' ||
    basename(dirname(cli)) !== 'packages' ||
    (cliEntry !== join(cli, 'dist', 'cli.mjs') &&
      cliEntry !== join(cli, 'project', 'openknowledge.mjs'))
  )
    throw new Error(
      'Run the bundled OpenKnowledge-OSS command or the checkout CLI with an OSS development build.',
    );
  return readOssServeBuild(join(cli, '../desktop/out/main'));
}

export function hostKindFor(cliEntry: string, env: NodeJS.ProcessEnv = process.env): HostKind {
  if (resolveDesktopProductName(env) === 'oss') {
    ossBuildFor(cliEntry);
    return 'app';
  }
  return packagedAppRoot(cliEntry) === null ? 'cli' : 'app';
}

const NPX_CACHE_ENTRY = /[/\\]_npx[/\\][0-9a-f]{16}[/\\]node_modules[/\\]/;

export function runsFromNpxCache(cliEntry: string): boolean {
  return NPX_CACHE_ENTRY.test(cliEntry);
}

export function ossHostOrigin(env: NodeJS.ProcessEnv) {
  if (env.OK_DESKTOP_HOST_DEVICE !== '1') return env.OK_CLOUD_ORIGIN?.trim() || undefined;
  if (env.OK_CLOUD_ORIGIN?.trim()) throw new Error('A device host cannot select a Cloud server.');
  return null;
}

export type OssService =
  | { readonly kind: 'device' }
  | { readonly kind: 'configured'; readonly server: string };

export function applyOssServiceToEnv(env: NodeJS.ProcessEnv, service: OssService): void {
  if (service.kind === 'device') {
    env.OK_DESKTOP_HOST_DEVICE = '1';
    env.OK_CLOUD_ORIGIN = '';
    return;
  }
  delete env.OK_DESKTOP_HOST_DEVICE;
  env.OK_CLOUD_ORIGIN = service.server;
}

export function envForGatewayExpectation(
  env: Readonly<Record<string, string | undefined>>,
  expectation: GatewayExpectation | undefined,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  if (expectation?.explicitOrigin === null) applyOssServiceToEnv(next, { kind: 'device' });
  else if (expectation?.explicitOrigin !== undefined)
    applyOssServiceToEnv(next, { kind: 'configured', server: expectation.explicitOrigin });
  return next;
}

export function coldOssOrigin(
  build: Pick<DesktopBuild, 'embeddedOrigin'>,
  origin: string | null | undefined,
  expectation: GatewayExpectation | undefined,
): string | undefined {
  return origin === null
    ? undefined
    : (expectation?.explicitOrigin ?? build.embeddedOrigin ?? undefined);
}

export async function ossColdService(entry: string, env: NodeJS.ProcessEnv): Promise<OssService> {
  const build = ossBuildFor(entry);
  const origin = ossHostOrigin(env);
  const { desktopGatewayExpectation } = await import('@inkeep/openknowledge-core/server');
  const server = coldOssOrigin(build, origin, desktopGatewayExpectation(build, origin));
  return server ? { kind: 'configured', server } : { kind: 'device' };
}

export type OssAdmission = 'resolved' | 'unresolved';

export async function admitOssCli(
  entry: string,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<OssAdmission> {
  if (resolveDesktopProductName(env) !== 'oss') return 'resolved';
  const build = ossBuildFor(entry);
  const [
    { backgroundHostPaths, desktopGatewayExpectation, GatewayConflictError, inspectLiveGateway },
    { assessLockHolder, verdictHoldsLock },
  ] = await Promise.all([
    import('@inkeep/openknowledge-core/server'),
    import('@inkeep/openknowledge-server'),
  ]);
  const origin = ossHostOrigin(env);
  const expectation = desktopGatewayExpectation(build, origin);
  const state = await inspectLiveGateway(backgroundHostPaths(DESKTOP_PRODUCTS.oss, home), {
    client: 'cli',
    expectation,
    version: build.version,
    timeoutMs: 1000,
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
  });
  if (state.kind === 'live') {
    if (!state.owner) throw new GatewayConflictError();
    applyOssServiceToEnv(env, state.owner.service);
    return 'resolved';
  }
  if (state.kind !== 'none') return 'unresolved';
  env.OK_CLOUD_ORIGIN = coldOssOrigin(build, origin, expectation) ?? '';
  return 'resolved';
}

export async function admitOssProcess(): Promise<OssAdmission> {
  try {
    return await admitOssCli(process.argv[1] ?? '', homedir(), process.env);
  } catch (error) {
    const { GatewayConflictError } = await import('@inkeep/openknowledge-core/server');
    const message = error instanceof Error ? error.message : String(error);
    const { values } = parseArgs({
      args: process.argv.slice(2),
      strict: false,
      options: { json: { type: 'boolean' }, format: { type: 'string' } },
    });
    if (error instanceof GatewayConflictError && (values.json === true || values.format === 'json'))
      process.stdout.write(JSON.stringify({ error: { code: 'host-unverified', message } }) + '\n');
    else process.stderr.write(message + '\n');
    process.exit(69);
  }
}
