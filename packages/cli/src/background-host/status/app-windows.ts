import { resolve } from 'node:path';
import {
  type AppWindowEntry,
  appWindowKey,
  type CloudAppWindowEntry,
} from '@inkeep/openknowledge-core/server';

export interface AppWindows {
  report(connection: number, windows: readonly AppWindowEntry[]): readonly CloudAppWindowEntry[];
  drop(connection: number): boolean;
  windows(): readonly AppWindowEntry[];
}

interface OpenBrainCandidates {
  readonly local: readonly { readonly id: string; readonly path: string }[];
  readonly cloud: readonly { readonly id: string; readonly backendId: string }[];
  readonly boundBackendIds: Iterable<string>;
}

export interface AppWindowsOptions {
  readonly realPath: (path: string) => Promise<string | undefined>;
  readonly changed: () => void;
}

function distinct(entries: readonly AppWindowEntry[]): AppWindowEntry[] {
  return [...new Map(entries.map((entry) => [appWindowKey(entry), entry])).values()];
}

export function createAppWindows(options: AppWindowsOptions): AppWindows {
  const reports = new Map<number, readonly AppWindowEntry[]>();
  const answered = new Map<number, Map<string, string | undefined>>();
  const keyLater = (
    connection: number,
    entry: Extract<AppWindowEntry, { readonly kind: 'local' }>,
  ) =>
    void options.realPath(entry.path).then((real) => {
      const known = answered.get(connection);
      if (real === undefined || known === undefined || !known.has(entry.path)) return;
      known.set(entry.path, real);
      const current = reports.get(connection);
      const index = current?.indexOf(entry) ?? -1;
      if (current === undefined || index === -1 || real === entry.path) return;
      reports.set(
        connection,
        current.map(
          (kept, at): AppWindowEntry => (at === index ? { kind: 'local', path: real } : kept),
        ),
      );
      options.changed();
    });
  return {
    report(connection, windows) {
      const before = new Set((reports.get(connection) ?? []).map(appWindowKey));
      const earlier = answered.get(connection);
      const known = new Map<string, string | undefined>();
      const asking: Extract<AppWindowEntry, { readonly kind: 'local' }>[] = [];
      const reported = windows.map((entry): AppWindowEntry => {
        if (entry.kind !== 'local') return entry;
        const path = resolve(entry.path);
        const real = earlier?.get(path);
        known.set(path, real);
        if (real !== undefined) return { kind: 'local', path: real };
        const asked = { kind: 'local' as const, path };
        asking.push(asked);
        return asked;
      });
      answered.set(connection, known);
      reports.delete(connection);
      reports.set(connection, reported);
      for (const entry of asking) keyLater(connection, entry);
      return reported.filter(
        (entry): entry is CloudAppWindowEntry =>
          entry.kind === 'cloud' && !before.has(appWindowKey(entry)),
      );
    },
    drop(connection) {
      answered.delete(connection);
      return reports.delete(connection);
    },
    windows: () => distinct([...reports.values()].reverse().flat()),
  };
}

export function openBrainIds(
  windows: readonly AppWindowEntry[],
  candidates: OpenBrainCandidates,
): string[] {
  if (windows.length === 0) return [];
  const local = new Map(candidates.local.map((brain) => [brain.path, brain.id]));
  const listed = new Map(candidates.cloud.map((brain) => [brain.backendId, brain.id]));
  const bound = new Set(candidates.boundBackendIds);
  const idOf = (entry: AppWindowEntry): string | undefined => {
    if (entry.kind === 'local') return local.get(entry.path);
    return listed.get(entry.brainId) ?? (bound.has(entry.brainId) ? entry.brainId : undefined);
  };
  return [
    ...new Set(
      windows.flatMap((entry) => {
        const id = idOf(entry);
        return id === undefined ? [] : [id];
      }),
    ),
  ];
}
