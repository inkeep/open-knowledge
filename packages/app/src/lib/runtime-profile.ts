import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import { getShownBrain, registerBrainScopeReset, subscribeShownBrain } from './brain-scope';

type HostWindow =
  | {
      okDesktop?: { windowKind: OkDesktopWindowKind };
      document?: Pick<Document, 'querySelector'>;
    }
  | undefined;

export function seededRuntimeProfile(windowLike: HostWindow): {
  brainRuntime: boolean;
  resolved: boolean;
} {
  if (windowLike?.okDesktop !== undefined) return { brainRuntime: false, resolved: true };
  if (windowLike?.document !== undefined && isCloudWebShell(windowLike.document))
    return { brainRuntime: true, resolved: true };
  return { brainRuntime: false, resolved: false };
}

const seed = seededRuntimeProfile(
  typeof window === 'undefined' ? undefined : (window as HostWindow),
);

let brainRuntime = seed.brainRuntime;
let resolved = seed.resolved;
const listeners = new Set<() => void>();

export function isRuntimeProfileResolved(): boolean {
  return resolved;
}

export function hasBrainRuntime(): boolean {
  return brainRuntime || (globalThis.window?.okDesktop !== undefined && getShownBrain() !== null);
}

export function setBrainRuntime(next: boolean): void {
  if (brainRuntime === next && resolved) return;
  brainRuntime = next;
  resolved = true;
  for (const listener of listeners) listener();
}

export function subscribeRuntimeProfile(listener: () => void): () => void {
  let seenRuntime = hasBrainRuntime();
  const onProfile = () => {
    seenRuntime = hasBrainRuntime();
    listener();
  };
  listeners.add(onProfile);
  const stopScope = subscribeShownBrain(() => {
    const runtime = hasBrainRuntime();
    if (runtime === seenRuntime) return;
    seenRuntime = runtime;
    listener();
  });
  return () => {
    listeners.delete(onProfile);
    stopScope();
  };
}

function restoreBrainRuntimeSeed(): boolean {
  if (brainRuntime === seed.brainRuntime && resolved === seed.resolved) return false;
  brainRuntime = seed.brainRuntime;
  resolved = seed.resolved;
  return true;
}

export function __resetBrainRuntimeForTests(): void {
  if (!restoreBrainRuntimeSeed()) return;
  for (const listener of listeners) listener();
}

registerBrainScopeReset(() => {
  if (!restoreBrainRuntimeSeed()) return;
  for (const listener of listeners) listener();
});
