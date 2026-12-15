import { randomUUID } from 'node:crypto';
import {
  type KeepaliveHandle,
  type KeepaliveLogger,
  startKeepalive,
} from '@inkeep/openknowledge-core/keepalive';
import type { BrainIdentity, DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { lockBaseUrl } from '@inkeep/openknowledge-server';
import type { DesktopLogger } from './desktop-logger.ts';
import { lockWsOrigin, type ServerLockMetadataLike } from './window-manager.ts';

export function toKeepaliveLogger(logger: DesktopLogger): KeepaliveLogger {
  return {
    info: (msg, ctx) => logger.info(ctx ?? {}, msg),
    warn: (msg, ctx) => logger.warn(ctx ?? {}, msg),
    error: (msg, ctx) => logger.error(ctx ?? {}, msg),
    debug: (msg, ctx) => logger.debug(ctx ?? {}, msg),
  };
}

export interface CreateDesktopKeepaliveDeps {
  readServerLock(lockDir: string): ServerLockMetadataLike | null;
  logger: KeepaliveLogger;
}

export interface CreateDesktopKeepaliveOpts {
  lockDir: string;
}

export function resolveKeepaliveWsOrigin(lock: ServerLockMetadataLike | null): string | undefined {
  if (!lock) return undefined;
  if (typeof lock.port !== 'number' || lock.port <= 0) return undefined;
  return lockWsOrigin(lock);
}

export function createDesktopKeepaliveFactory(
  deps: CreateDesktopKeepaliveDeps,
): (opts: CreateDesktopKeepaliveOpts) => KeepaliveHandle {
  return (opts) => {
    const connectionId = randomUUID();
    return startKeepalive({
      resolveWsUrl: async () => resolveKeepaliveWsOrigin(deps.readServerLock(opts.lockDir)),
      connectionId,
      pid: process.pid,
      logger: deps.logger,
    });
  };
}

export interface LockedServer {
  readonly port: number;
  readonly url?: string;
}

export function startLockedServerKeepalive(deps: {
  readonly readServerLock: (lockDir: string) => LockedServer | null;
  readonly logger: KeepaliveLogger;
}): (lockDir: string) => KeepaliveHandle {
  return (lockDir) =>
    startKeepalive({
      resolveWsUrl: async () => {
        const lock = deps.readServerLock(lockDir);
        const base = lock === null ? null : lockBaseUrl(lock, { fallbackHost: '127.0.0.1' });
        return base === null ? undefined : base.replace(/^http/, 'ws');
      },
      connectionId: randomUUID(),
      pid: process.pid,
      logger: deps.logger,
    });
}

export interface ShownBrains {
  onBrainShown(listener: (change: { brain: BrainIdentity; shown: boolean }) => void): () => void;
  showing(brain: BrainIdentity): readonly unknown[];
}

export function keepShownBrainsAlive(deps: {
  readonly shown: readonly ShownBrains[];
  readonly servers: {
    lockDirOf(brain: DeviceBrainId): string | null;
    onReady(listener: (brain: DeviceBrainId) => void): () => void;
  };
  readonly start: (lockDir: string) => KeepaliveHandle;
}): () => void {
  const alive = new Map<DeviceBrainId, KeepaliveHandle>();
  const isShown = (brain: DeviceBrainId) =>
    deps.shown.some((source) => source.showing({ host: 'device', brainId: brain }).length > 0);
  const open = (brain: DeviceBrainId) => {
    if (alive.has(brain) || !isShown(brain)) return;
    const lockDir = deps.servers.lockDirOf(brain);
    if (lockDir !== null) alive.set(brain, deps.start(lockDir));
  };
  const close = (brain: DeviceBrainId) => {
    if (isShown(brain)) return;
    alive.get(brain)?.close();
    alive.delete(brain);
  };
  const stops = [
    ...deps.shown.map((source) =>
      source.onBrainShown(({ brain, shown }) => {
        if (brain.host !== 'device') return;
        if (shown) open(brain.brainId);
        else close(brain.brainId);
      }),
    ),
    deps.servers.onReady(open),
  ];
  return () => {
    for (const stop of stops) stop();
    for (const handle of alive.values()) handle.close();
    alive.clear();
  };
}
