import type { BrainRef, DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { type AppWindowEntry, appWindowKey } from '@inkeep/openknowledge-core/server';

const OPEN_BRAINS_REPORT_DELAY_MS = 250;

export interface BrainWindow {
  readonly projectPath: string;
  readonly cloud?: { readonly origin: string; readonly projectId: string };
  readonly ephemeral?: unknown;
}

export function brainWindowEntry(window: BrainWindow): AppWindowEntry | null {
  if (window.ephemeral !== undefined) return null;
  return window.cloud === undefined
    ? { kind: 'local', path: window.projectPath }
    : { kind: 'cloud', origin: window.cloud.origin, brainId: window.cloud.projectId };
}

export interface OpenBrainsReporter {
  focused(window: BrainWindow): void;
  changed(): void;
  close(): void;
}

export function createOpenBrainsReporter(deps: {
  readonly windows: () => readonly BrainWindow[];
  readonly report: (brains: readonly AppWindowEntry[]) => void;
  readonly delayMs?: number;
}): OpenBrainsReporter {
  let focusOrder: string[] = [];
  let reported: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    const open = new Map<string, AppWindowEntry>();
    for (const window of deps.windows()) {
      const entry = brainWindowEntry(window);
      if (entry !== null) open.set(appWindowKey(entry), entry);
    }
    const rank = (key: string) => {
      const at = focusOrder.indexOf(key);
      return at === -1 ? focusOrder.length : at;
    };
    const brains = [...open].sort(([a], [b]) => rank(a) - rank(b)).map(([, entry]) => entry);
    const digest = JSON.stringify(brains);
    if (digest === reported) return;
    reported = digest;
    deps.report(brains);
  };

  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(flush, deps.delayMs ?? OPEN_BRAINS_REPORT_DELAY_MS);
    timer.unref?.();
  };

  return {
    focused(window) {
      const entry = brainWindowEntry(window);
      if (entry === null) return;
      const key = appWindowKey(entry);
      focusOrder = [key, ...focusOrder.filter((held) => held !== key)];
      schedule();
    },
    changed: schedule,
    close() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function shownBrainEntries(
  brains: readonly BrainRef[],
  localFolder: (brain: DeviceBrainId) => string | null,
): AppWindowEntry[] {
  return brains.flatMap((brain): AppWindowEntry[] => {
    if (brain.host === 'cloud')
      return [{ kind: 'cloud', origin: brain.account.server, brainId: brain.brainId }];
    const folder = localFolder(brain.brainId);
    return folder === null ? [] : [{ kind: 'local', path: folder }];
  });
}

export interface ShownBrainsSource {
  shownBrains(): readonly BrainRef[];
  onChange(listener: () => void): () => void;
}

export interface LocalFoldersSource {
  folderOf(brain: DeviceBrainId): string | null;
  onReady(listener: (brain: DeviceBrainId) => void): () => void;
}

export function reportShownBrains(deps: {
  readonly shown: ShownBrainsSource;
  readonly folders: LocalFoldersSource;
  readonly report: (brains: readonly AppWindowEntry[]) => void;
}): () => void {
  let reported = JSON.stringify([]);
  const send = () => {
    const brains = shownBrainEntries(deps.shown.shownBrains(), (brain) =>
      deps.folders.folderOf(brain),
    );
    const digest = JSON.stringify(brains);
    if (digest === reported) return;
    reported = digest;
    deps.report(brains);
  };
  const stops = [deps.shown.onChange(send), deps.folders.onReady(send)];
  return () => {
    for (const stop of stops) stop();
  };
}
