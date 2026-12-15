import type { CloudAssetRemoveRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import type { AssetRoot, AssetRootKind } from '@inkeep/openknowledge-daemon/bindings';
import type { CloudAssetDrop, CloudAssetDrops } from '../state-store.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';
import type { AssetWriteHandoff } from './asset-write.ts';

export const ASSET_DROPS_KEPT_PER_BRAIN = 500;

type BrainDrops = Readonly<Record<string, CloudAssetDrop>>;

type WrittenFile = Pick<
  AssetWriteHandoff,
  'projectUrl' | 'relPath' | 'sha256' | 'deduped' | 'root'
>;

interface AssetDropRegistryDeps {
  readonly load: () => CloudAssetDrops;
  readonly save: (drops: CloudAssetDrops) => void;
  readonly tracked: (brainUrl: string, relPath: string) => boolean;
  readonly now?: () => number;
}

export interface AssetDropRegistry {
  written(file: WrittenFile): void;
  observe(brainUrl: string, event: DaemonEvent): void;
  removed(brainUrl: string, relPath: string): void;
  forget(brainUrl: string, root: AssetRootKind): void;
  dropAt(brainUrl: string, relPath: string): CloudAssetDrop | null;
  pendingIn(brainUrl: string, roots: readonly AssetRoot[]): readonly string[];
  pendingAt<Root extends AssetRoot>(
    brainUrl: string,
    roots: readonly Root[],
  ): readonly { readonly relPath: string; readonly root: Root }[];
}

export type AssetRemoveGate =
  | { readonly kind: 'drop'; readonly sha256: string }
  | {
      readonly kind: 'refused';
      readonly reason: Extract<CloudAssetRemoveRefusal, 'not-pending' | 'not-a-drop'>;
    };

interface AssetRemoveGateSources {
  readonly relay: Pick<AssetStatusRelay, 'tracked'>;
  readonly drops: Pick<AssetDropRegistry, 'dropAt'>;
}

export function assetRemoveGate(
  sources: AssetRemoveGateSources,
): (brainUrl: string, relPath: string) => AssetRemoveGate {
  return (brainUrl, relPath) => {
    if (!sources.relay.tracked(brainUrl, relPath)) {
      return { kind: 'refused', reason: 'not-pending' };
    }
    const drop = sources.drops.dropAt(brainUrl, relPath);
    if (drop === null) return { kind: 'refused', reason: 'not-a-drop' };
    return { kind: 'drop', sha256: drop.sha256 };
  };
}

export function createAssetDropRegistry(deps: AssetDropRegistryDeps): AssetDropRegistry {
  const now = deps.now ?? Date.now;

  function dropsOf(brainUrl: string): BrainDrops {
    const all = deps.load();
    return Object.hasOwn(all, brainUrl) ? all[brainUrl] : {};
  }

  function store(brainUrl: string, drops: BrainDrops): void {
    const rest = withoutKey(deps.load(), brainUrl);
    deps.save(Object.keys(drops).length === 0 ? rest : { ...rest, [brainUrl]: drops });
  }

  function forgetAt(brainUrl: string, relPath: string): void {
    const drops = dropsOf(brainUrl);
    if (Object.hasOwn(drops, relPath)) store(brainUrl, withoutKey(drops, relPath));
  }

  function move(brainUrl: string, from: string, to: string): void {
    const drops = dropsOf(brainUrl);
    if (!Object.hasOwn(drops, from)) return;
    store(brainUrl, { ...withoutKey(drops, from), [to]: drops[from] });
  }

  function pendingAt<Root extends AssetRoot>(
    brainUrl: string,
    roots: readonly Root[],
  ): { readonly relPath: string; readonly root: Root }[] {
    return Object.entries(dropsOf(brainUrl)).flatMap(([relPath, drop]) => {
      const root = roots.find((candidate) =>
        drop.folder === undefined ? candidate.kind === 'folder' : candidate.folder === drop.folder,
      );
      return root === undefined ? [] : [{ relPath, root }];
    });
  }

  return {
    written(file) {
      if (file.deduped) return;
      const drops: BrainDrops = {
        ...withoutKey(dropsOf(file.projectUrl), file.relPath),
        [file.relPath]: {
          sha256: file.sha256,
          writtenMs: now(),
          folder: file.root.folder,
          root: file.root.kind,
        },
      };
      store(
        file.projectUrl,
        newestKept(drops, (relPath) => deps.tracked(file.projectUrl, relPath)),
      );
    },

    observe(brainUrl, event) {
      switch (event.kind) {
        case 'upload-settled':
          forgetAt(brainUrl, event.relPath);
          return;
        case 'upload-status':
          if (event.status.kind === 'gone') forgetAt(brainUrl, event.relPath);
          return;
        case 'upload-created':
          if (event.deduped) forgetAt(brainUrl, event.relPath);
          return;
        case 'notice':
          if (event.reason === 'asset-kept-both' && event.doc !== null && event.detail !== null) {
            move(brainUrl, event.doc, event.detail);
          }
          return;
        default:
          return;
      }
    },

    removed(brainUrl, relPath) {
      forgetAt(brainUrl, relPath);
    },

    forget(brainUrl, root) {
      const drops = dropsOf(brainUrl);
      const kept = Object.fromEntries(
        Object.entries(drops).filter(([, drop]) => (drop.root ?? 'folder') !== root),
      );
      if (Object.keys(kept).length !== Object.keys(drops).length) store(brainUrl, kept);
    },

    dropAt(brainUrl, relPath) {
      const drops = dropsOf(brainUrl);
      return Object.hasOwn(drops, relPath) ? drops[relPath] : null;
    },

    pendingIn(brainUrl, roots) {
      return pendingAt(brainUrl, roots).map(({ relPath }) => relPath);
    },

    pendingAt,
  };
}

function newestKept(drops: BrainDrops, tracked: (relPath: string) => boolean): BrainDrops {
  const untracked = Object.entries(drops).filter(([relPath]) => !tracked(relPath));
  if (untracked.length <= ASSET_DROPS_KEPT_PER_BRAIN) return drops;
  const evicted = new Set(
    untracked
      .sort(([, a], [, b]) => b.writtenMs - a.writtenMs)
      .slice(ASSET_DROPS_KEPT_PER_BRAIN)
      .map(([relPath]) => relPath),
  );
  return Object.fromEntries(Object.entries(drops).filter(([relPath]) => !evicted.has(relPath)));
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([candidate]) => candidate !== key));
}
