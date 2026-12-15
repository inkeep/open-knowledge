import type {
  OkAccountBridge,
  OkDesktopBridge,
  OkLandingBridge,
  OkLocalBrainsBridge,
  OkLoneFileBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';

export function windowBridge(): OkDesktopBridge {
  const bridge = typeof window === 'undefined' ? undefined : window.okDesktop;
  if (bridge === undefined) throw new Error('This page has no desktop bridge.');
  return bridge;
}

function member<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`This desktop window has no ${name} bridge.`);
  return value;
}

export function localBrainsBridge(): OkLocalBrainsBridge {
  return member(windowBridge().localBrains, 'localBrains');
}

export function landingBridge(): OkLandingBridge {
  return member(windowBridge().landing, 'landing');
}

export function accountBridge(): OkAccountBridge {
  return member(windowBridge().account, 'account');
}

export function loneFileBridge(): OkLoneFileBridge {
  return member(windowBridge().loneFile, 'loneFile');
}

export function newWaiterId(): string {
  return crypto.randomUUID();
}
