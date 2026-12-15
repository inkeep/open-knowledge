import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as nativeConfig from '@inkeep/openknowledge-native-config';
import { messageOf } from './error-message.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import type { PublicationExchange, PublicationExchangePurpose } from './materializer.ts';
import { isMissingFile } from './publication.ts';
import { countPublicationExchangeFallback } from './telemetry.ts';

type PlatformFallback = 'unseen-by-watchers' | 'unsupported-platform';

type VolumeFallback = 'unsupported-volume' | 'refused' | 'lost-displaced-file';

export type PublicationExchangeFallback =
  | PlatformFallback
  | 'unavailable'
  | 'probe-failed'
  | VolumeFallback;

export interface NativeExchangeAddon {
  readonly exchangeFiles?: (from: string, to: string) => boolean;
  readonly exchangeSupported?: (directory: string) => boolean;
}

export interface NativeExchangeOptions {
  readonly addon?: NativeExchangeAddon;
  readonly logger?: Pick<DaemonLogger, 'info' | 'warn' | 'error'>;
  readonly platform?: NodeJS.Platform;
}

interface NativeExchangeCalls {
  readonly exchangeFiles: (from: string, to: string) => boolean;
  readonly exchangeSupported: (directory: string) => boolean;
}

const PLATFORM_FALLBACKS: ReadonlySet<PublicationExchangeFallback> = new Set<PlatformFallback>([
  'unseen-by-watchers',
  'unsupported-platform',
]);

async function identity(path: string): Promise<string | null> {
  try {
    const entry = await lstat(path, { bigint: true });
    return `${entry.dev}:${entry.ino}`;
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

function platformFallback(platform: NodeJS.Platform): PlatformFallback | null {
  if (platform === 'darwin') return null;
  return platform === 'linux' ? 'unseen-by-watchers' : 'unsupported-platform';
}

async function device(path: string): Promise<bigint> {
  return (await lstat(dirname(path), { bigint: true })).dev;
}

export function createNativeExchange(options: NativeExchangeOptions = {}): PublicationExchange {
  const addon = options.addon ?? nativeConfig;
  const logger = options.logger ?? getDaemonLogger('publication-exchange');
  const withheld = platformFallback(options.platform ?? process.platform);
  const logged = new Set<string>();
  const declined = new Map<bigint, VolumeFallback>();
  let resolved: NativeExchangeCalls | null | undefined;
  const calls = (): NativeExchangeCalls | null => {
    if (resolved === undefined) {
      const { exchangeFiles, exchangeSupported } = addon;
      resolved =
        typeof exchangeFiles === 'function' && typeof exchangeSupported === 'function'
          ? { exchangeFiles, exchangeSupported }
          : null;
    }
    return resolved;
  };
  const report = (
    level: 'info' | 'warn' | 'error',
    scope: string,
    data: object,
    message: string,
  ): void => {
    if (logged.has(scope)) return;
    logged.add(scope);
    logger[level](data, message);
  };
  const fallBack = (
    reason: PublicationExchangeFallback,
    scope: string,
    data: object,
    purpose: PublicationExchangePurpose,
  ): false => {
    if (purpose === 'restore') return false;
    countPublicationExchangeFallback(reason);
    report(
      PLATFORM_FALLBACKS.has(reason) ? 'info' : 'warn',
      scope,
      { reason, ...data },
      'Replacing existing files in two steps instead of one exchange',
    );
    return false;
  };
  const onVolume = (
    reason: VolumeFallback,
    target: string,
    volume: bigint,
    purpose: PublicationExchangePurpose,
  ): false => fallBack(reason, `${reason}:${volume}`, { directory: dirname(target) }, purpose);
  const decline = (
    reason: VolumeFallback,
    target: string,
    volume: bigint,
    purpose: PublicationExchangePurpose,
  ): false => {
    declined.set(volume, reason);
    return onVolume(reason, target, volume, purpose);
  };
  const probeFailed = (
    target: string,
    error: unknown,
    purpose: PublicationExchangePurpose,
  ): false => {
    if (purpose === 'restore') throw error;
    const directory = dirname(target);
    return fallBack(
      'probe-failed',
      `probe-failed:${directory}`,
      { directory, error: messageOf(error) },
      purpose,
    );
  };
  const lostDisplaced = async (target: string): Promise<true> => {
    const volume = await device(target);
    declined.set(volume, 'lost-displaced-file');
    report(
      'error',
      `lost-displaced-file:${volume}`,
      { reason: 'lost-displaced-file', directory: dirname(target) },
      'The volume reported a swap but lost the file it displaced, so files on it are replaced in two steps from now on',
    );
    return true;
  };
  return {
    async supports(target, purpose) {
      if (withheld !== null) return fallBack(withheld, withheld, {}, purpose);
      const native = calls();
      if (native === null) return fallBack('unavailable', 'unavailable', {}, purpose);
      let volume: bigint;
      try {
        volume = await device(target);
      } catch (error) {
        return probeFailed(target, error, purpose);
      }
      const remembered = declined.get(volume);
      if (remembered !== undefined) return onVolume(remembered, target, volume, purpose);
      let supported: boolean;
      try {
        supported = native.exchangeSupported(dirname(target));
      } catch (error) {
        return probeFailed(target, error, purpose);
      }
      if (!supported) return decline('unsupported-volume', target, volume, purpose);
      return true;
    },
    async swap(from, to, purpose) {
      const native = calls();
      if (native === null) return fallBack('unavailable', 'unavailable', {}, purpose);
      const parked = await identity(from);
      const displaced = await identity(to);
      const reported = native.exchangeFiles(from, to);
      if (!reported) return decline('refused', to, await device(to), purpose);
      const landed = await identity(to);
      const left = await identity(from);
      if (landed === parked && left === displaced) return true;
      if (landed === displaced && left === parked)
        return decline('refused', to, await device(to), purpose);
      if (landed === parked && left === null) return lostDisplaced(to);
      return true;
    },
  };
}
