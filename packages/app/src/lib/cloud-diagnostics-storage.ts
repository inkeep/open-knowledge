import {
  CLOUD_DIAGNOSTICS_FORGET_EVENT,
  CLOUD_DIAGNOSTICS_STORAGE_NAMES,
} from '@inkeep/openknowledge-core/cloud-constants';
import { currentAccountSession } from './account-session';

function forgetCloudDiagnostics(): void {
  try {
    for (const name of CLOUD_DIAGNOSTICS_STORAGE_NAMES) window.sessionStorage.removeItem(name);
  } catch {}
}

export function installCloudDiagnosticsAccountReset(): () => void {
  const loadedSession = currentAccountSession();
  const forgetIfAccountEnded = () => {
    if (currentAccountSession() === loadedSession) return;
    window.dispatchEvent(new Event(CLOUD_DIAGNOSTICS_FORGET_EVENT));
    forgetCloudDiagnostics();
  };
  window.addEventListener('pagehide', forgetIfAccountEnded);
  return () => window.removeEventListener('pagehide', forgetIfAccountEnded);
}
