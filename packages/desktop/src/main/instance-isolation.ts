import { basename, dirname, join } from 'node:path';

export function sanitizeInstanceName(raw: string): string {
  return raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
}

export function deriveInstanceUserDataDir(
  baseUserData: string,
  rawInstanceName: string,
): string | null {
  const safe = sanitizeInstanceName(rawInstanceName);
  if (safe.length === 0) return null;
  return join(dirname(baseUserData), `${basename(baseUserData)} (${safe})`);
}

const UPDATER_FEED_OVERRIDE_INSTANCE = 'updater-feed-override';

export interface UpdaterFeedOverrideLaunch {
  feedOverride: string | undefined;
  userDataDirChosen: boolean;
}

export function updaterFeedOverrideUserDataDir(
  baseUserData: string,
  launch: UpdaterFeedOverrideLaunch,
): string | null {
  if (!launch.feedOverride || launch.userDataDirChosen) return null;
  return deriveInstanceUserDataDir(baseUserData, UPDATER_FEED_OVERRIDE_INSTANCE);
}
