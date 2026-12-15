import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CLOUD_MCP_PATH } from '../../constants/cloud.ts';
import { currentDesktopProduct } from '../../constants/product.ts';
import { atomicWriteFileSync } from '../../util/atomic-yaml-write.ts';
import { readRunFileJson, trustedRunFile } from '../gateway/discovery.ts';
import { ensurePrivateRunDir } from '../gateway/token.ts';
import type { BackgroundHostPaths } from '../paths.ts';

export const USER_START_SOURCES = ['menu', 'tray', 'app'] as const;
export type UserStartSource = (typeof USER_START_SOURCES)[number];

export const HOST_TRIGGERS = ['login', 'app', 'pipe', 'cli', 'menu', 'user', 'update'] as const;
export type HostTrigger = (typeof HOST_TRIGGERS)[number];

export const HOST_CHILD_ARG_PREFIX = '--ok-cloud-host-child=';

export function hostChildArg(hostPid: number): string {
  return `${HOST_CHILD_ARG_PREFIX}${hostPid}`;
}

export const HOST_PROCESS_KINDS = ['gateway-host', 'project-server', 'folder-sync'] as const;

export type HostProcessKind = (typeof HOST_PROCESS_KINDS)[number];

export interface HostProcess {
  readonly pid: number;
  readonly kind: HostProcessKind;
  readonly project?: string;
  readonly startedAt: string;
}

export const BRAIN_CHECK_PROCESS_KIND = 'brain-check-helper';

export const REPORTED_HOST_PROCESS_KINDS = [
  ...HOST_PROCESS_KINDS,
  BRAIN_CHECK_PROCESS_KIND,
] as const;

export interface ReportedHostProcess extends Omit<HostProcess, 'kind'> {
  readonly kind: (typeof REPORTED_HOST_PROCESS_KINDS)[number];
}

export const LAUNCH_REQUEST_MAX_AGE_MS = 60_000;

export type HostInstallKind = 'app' | 'cli';

export const PIPE_RECONNECT_POLL_MS = 2_000;

export function backgroundProcessName(): string {
  return `${currentDesktopProduct().productName} background process`;
}

const ClientInfoSchema = z.object({
  localMcpUrl: z.string().nullable(),
  cloudMcpUrl: z.string().nullable(),
  cloudOrigin: z.string().nullable(),
});

export type ClientInfo = z.infer<typeof ClientInfoSchema>;

const LaunchRequestSchema = z.object({
  trigger: z.enum(HOST_TRIGGERS),
  requestedAt: z.string(),
  by: z.enum(USER_START_SOURCES).optional(),
});

export type LaunchRequest = z.infer<typeof LaunchRequestSchema>;

type StatePaths = Pick<BackgroundHostPaths, 'home' | 'runDir'>;

export function readTrusted<T>(
  home: string,
  path: string,
  schema: z.ZodType<T>,
  warn?: (message: string) => void,
): T | null {
  const result = readRunFileJson(home, path);
  if (result.kind === 'missing') return null;
  if (result.kind === 'untrusted') {
    if (existsSync(path))
      warn?.(`${path} was skipped because it is not a private file owned by this user`);
    return null;
  }
  if (result.kind === 'unreadable') {
    warn?.(`${path} was skipped because it could not be read (${result.reason})`);
    return null;
  }
  const parsed = schema.safeParse(result.value);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.map((issue) =>
    issue.path.length ? `${issue.path.join('.')}: invalid field` : 'invalid record',
  );
  warn?.(`${path} was skipped because it could not be read (${fields.join('; ')})`);
  return null;
}

export function writePrivate(paths: StatePaths, path: string, value: unknown): void {
  ensurePrivateRunDir(paths);
  atomicWriteFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function writeLaunchRequest(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir' | 'launchRequestPath'>,
  request: { readonly trigger: HostTrigger; readonly by?: UserStartSource },
  now: Date = new Date(),
): LaunchRequest {
  const written: LaunchRequest = {
    trigger: request.trigger,
    requestedAt: now.toISOString(),
    ...(request.by ? { by: request.by } : {}),
  };
  writePrivate(paths, paths.launchRequestPath, written);
  return written;
}

const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function freshLaunchRequest(request: LaunchRequest | null, now: number): LaunchRequest | null {
  if (request === null || !ZONED_TIMESTAMP.test(request.requestedAt)) return null;
  const age = now - Date.parse(request.requestedAt);
  return age >= 0 && age <= LAUNCH_REQUEST_MAX_AGE_MS ? request : null;
}

export function readLaunchRequest(
  paths: Pick<BackgroundHostPaths, 'home' | 'launchRequestPath'>,
  now: number = Date.now(),
): LaunchRequest | null {
  return freshLaunchRequest(
    readTrusted(paths.home, paths.launchRequestPath, LaunchRequestSchema),
    now,
  );
}

export function readAndClearLaunchRequest(
  paths: Pick<BackgroundHostPaths, 'home' | 'launchRequestPath'>,
  now: number = Date.now(),
  warn?: (message: string) => void,
): LaunchRequest | null {
  if (!trustedRunFile(paths.home, paths.launchRequestPath)) {
    rmSync(paths.launchRequestPath, { force: true });
    return null;
  }
  let request: LaunchRequest | null = null;
  try {
    const parsed = LaunchRequestSchema.safeParse(
      JSON.parse(readFileSync(paths.launchRequestPath, 'utf8')),
    );
    if (parsed.success) request = parsed.data;
    else
      warn?.(
        `the launch request at ${paths.launchRequestPath} could not be read (${parsed.error.issues.map((issue) => issue.message).join('; ')}); starting with the default trigger`,
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    warn?.(
      `the launch request at ${paths.launchRequestPath} could not be read (${message(error)}); starting with the default trigger`,
    );
  }
  rmSync(paths.launchRequestPath, { force: true });
  return freshLaunchRequest(request, now);
}

const StartFailureSchema = z.object({ error: z.string() });

function startFailurePath(paths: Pick<BackgroundHostPaths, 'runDir'>, startId: string): string {
  return join(paths.runDir, `start-failure-${startId}.json`);
}

export function writeStartFailure(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>,
  startId: string,
  error: string,
): void {
  writePrivate(paths, startFailurePath(paths, startId), { error });
}

export function takeStartFailure(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>,
  startId: string,
): string | null {
  const path = startFailurePath(paths, startId);
  const record = readTrusted(paths.home, path, StartFailureSchema);
  if (record === null) return null;
  rmSync(path, { force: true });
  return record.error;
}

export function readClientInfo(
  paths: Pick<BackgroundHostPaths, 'home' | 'clientInfoPath'>,
): ClientInfo | null {
  return readTrusted(paths.home, paths.clientInfoPath, ClientInfoSchema);
}

export function cloudMcpUrlFor(origin: string | null): string | null {
  if (origin === null) return null;
  try {
    return new URL(CLOUD_MCP_PATH, origin).href;
  } catch {
    return null;
  }
}

export function writeClientInfo(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir' | 'clientInfoPath'>,
  info: { readonly localMcpUrl: string | null; readonly cloudOrigin: string | null },
): ClientInfo {
  const written = {
    localMcpUrl: info.localMcpUrl,
    cloudMcpUrl: cloudMcpUrlFor(info.cloudOrigin),
    cloudOrigin: info.cloudOrigin,
  };
  writePrivate(paths, paths.clientInfoPath, written);
  return written;
}
