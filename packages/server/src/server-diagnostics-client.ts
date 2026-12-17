import {
  type DesktopProductName,
  desktopOwner,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { createLocalApiClient, INSTANCE_SECRET_HEADER } from '@inkeep/openknowledge-core/local-api';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import { readRetireSecret } from './local-retire.ts';
import { lockBaseUrl } from './process-lock.ts';
import { readServerLock } from './server-lock.ts';

export async function sendServerDiagnostics(
  lockDir: string,
  record: DeviceSettingValue<'diagnostics.record'>,
  signal: AbortSignal,
  channel: DesktopProductName = resolveDesktopProductName(),
): Promise<'applied' | 'unavailable'> {
  const owner = desktopOwner(channel);
  const observed = readServerLock(lockDir);
  if (!observed || observed.channel !== owner || observed.draining) return 'unavailable';
  const secret = await readRetireSecret(lockDir);
  if (!secret) return 'unavailable';
  const current = readServerLock(lockDir);
  if (
    !current ||
    current.draining ||
    current.channel !== owner ||
    current.pid !== observed.pid ||
    current.startedAt !== observed.startedAt
  )
    return 'unavailable';
  const origin = lockBaseUrl(current);
  if (!origin) return 'unavailable';
  const client = createLocalApiClient({
    origin,
    validation: 'full',
    headers: { [INSTANCE_SECRET_HEADER]: secret },
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
  });
  await client.server.diagnostics.replace({ record }, { signal });
  return 'applied';
}
