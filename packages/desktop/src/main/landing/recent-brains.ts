import {
  type BrainIdentity,
  type BrainKey,
  brainKey,
  type CloudServer,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import {
  clearRecentBrains,
  forgetRecentBrain,
  forgetRecentCloudBrains,
  type RecentBrain,
  recordRecentBrain,
  renameRecentBrain,
} from '../state-store.ts';
import type { LandingState } from './landing.ts';

export interface RecentBrainsDeps<Id> {
  readonly views: {
    windows(): readonly { readonly window: Id; readonly view: WindowView }[];
    onChange(listener: () => void): () => void;
  };
  readonly state: LandingState;
  readonly now: () => Date;
  readonly onRecentsChanged: () => void;
}

export interface RecentBrains {
  list(): readonly RecentBrain[];
  forget(brain: BrainIdentity): void;
  clear(): void;
  accountSignedOut(server: CloudServer): void;
  dispose(): void;
}

export function trackRecentBrains<Id>(deps: RecentBrainsDeps<Id>): RecentBrains {
  const lastRecorded = new Map<Id, { readonly brain: BrainKey; readonly name: string }>();

  const recordReports = () => {
    let changed = false;
    const present = new Set<Id>();
    for (const { window, view } of deps.views.windows()) {
      present.add(window);
      if (view.kind !== 'brain') {
        lastRecorded.delete(window);
        continue;
      }
      if (view.name === null) continue;
      const brain = identityOf(view.brain);
      const shown = { brain: brainKey(brain), name: view.name };
      const last = lastRecorded.get(window);
      if (last?.brain === shown.brain && last.name === shown.name) continue;
      lastRecorded.set(window, shown);
      const state = deps.state.read();
      deps.state.write(
        last?.brain === shown.brain
          ? renameRecentBrain(state, brain, view.name)
          : recordRecentBrain(state, {
              brain,
              name: view.name,
              openedAt: deps.now().toISOString(),
            }),
      );
      changed = true;
    }
    for (const window of lastRecorded.keys()) {
      if (!present.has(window)) lastRecorded.delete(window);
    }
    if (changed) deps.onRecentsChanged();
  };

  const stop = deps.views.onChange(recordReports);

  return {
    list: () => deps.state.read().recentBrains,
    forget(brain) {
      deps.state.write(forgetRecentBrain(deps.state.read(), brain));
      deps.onRecentsChanged();
    },
    clear() {
      deps.state.write(clearRecentBrains(deps.state.read()));
      deps.onRecentsChanged();
    },
    accountSignedOut(server) {
      deps.state.write(forgetRecentCloudBrains(deps.state.read(), server));
      deps.onRecentsChanged();
    },
    dispose: stop,
  };
}
