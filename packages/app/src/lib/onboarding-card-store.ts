import { useSyncExternalStore } from 'react';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';

export const ONBOARDING_CARD_STORAGE_KEY = 'ok-onboarding-card-v1';

type OnboardingStep = 'brain' | 'file' | 'invited' | 'usedAgents';

export interface OnboardingCardState {
  readonly initialized: boolean;
  readonly steps: Readonly<Record<OnboardingStep, boolean>>;
  readonly dismissed: boolean;
  readonly completed: boolean;
}

const DEFAULT_ONBOARDING_CARD_STATE: OnboardingCardState = {
  initialized: false,
  steps: { brain: false, file: false, invited: false, usedAgents: false },
  dismissed: false,
  completed: false,
};

export type OnboardingCardStorage = Pick<StoredItem, 'read' | 'write'> &
  Partial<Pick<StoredItem, 'watch'>>;

export interface OnboardingCardStore {
  getSnapshot(): OnboardingCardState;
  subscribe(listener: () => void): () => void;
  activate(): void;
  markStepComplete(step: OnboardingStep): void;
  dismiss(): void;
  markCompleted(): void;
}

function asFlag(value: unknown): boolean {
  return value === true;
}

function coerceState(parsed: unknown): OnboardingCardState {
  if (typeof parsed !== 'object' || parsed === null) return DEFAULT_ONBOARDING_CARD_STATE;
  const obj = parsed as Record<string, unknown>;
  const steps =
    typeof obj.steps === 'object' && obj.steps !== null
      ? (obj.steps as Record<string, unknown>)
      : {};
  return {
    initialized: asFlag(obj.initialized),
    steps: {
      brain: asFlag(steps.brain),
      file: asFlag(steps.file),
      invited: asFlag(steps.invited),
      usedAgents: asFlag(steps.usedAgents) || asFlag(steps.askedAi),
    },
    dismissed: asFlag(obj.dismissed),
    completed: asFlag(obj.completed),
  };
}

export function isOnboardingChecklistSettled(state: OnboardingCardState): boolean {
  return state.dismissed || state.completed;
}

export function isOnboardingChecklistOpen(state: OnboardingCardState): boolean {
  return state.initialized && !isOnboardingChecklistSettled(state);
}

function readPersistedState(storage: OnboardingCardStorage | undefined): OnboardingCardState {
  const raw = storage?.read() ?? null;
  if (raw === null) return DEFAULT_ONBOARDING_CARD_STATE;
  try {
    return coerceState(JSON.parse(raw));
  } catch (err) {
    console.warn('[onboarding-card-store] the saved checklist is not readable', err);
    return DEFAULT_ONBOARDING_CARD_STATE;
  }
}

function eitherState(a: OnboardingCardState, b: OnboardingCardState): OnboardingCardState {
  return {
    initialized: a.initialized || b.initialized,
    steps: {
      brain: a.steps.brain || b.steps.brain,
      file: a.steps.file || b.steps.file,
      invited: a.steps.invited || b.steps.invited,
      usedAgents: a.steps.usedAgents || b.steps.usedAgents,
    },
    dismissed: a.dismissed || b.dismissed,
    completed: a.completed || b.completed,
  };
}

function sameState(a: OnboardingCardState, b: OnboardingCardState): boolean {
  return (
    a.initialized === b.initialized &&
    a.dismissed === b.dismissed &&
    a.completed === b.completed &&
    a.steps.brain === b.steps.brain &&
    a.steps.file === b.steps.file &&
    a.steps.invited === b.steps.invited &&
    a.steps.usedAgents === b.steps.usedAgents
  );
}

export function createOnboardingCardStore(
  storage: OnboardingCardStorage | undefined,
): OnboardingCardStore {
  let loaded: OnboardingCardState | null = null;
  const listeners = new Set<() => void>();
  let unwatch: (() => void) | null = null;

  function getSnapshot(): OnboardingCardState {
    loaded ??= readPersistedState(storage);
    return loaded;
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function commit(next: OnboardingCardState): void {
    loaded = eitherState(readPersistedState(storage), next);
    storage?.write(JSON.stringify(loaded));
    notify();
  }

  function savedElsewhere(): void {
    loaded = null;
    notify();
  }

  return {
    getSnapshot,

    subscribe(listener): () => void {
      listeners.add(listener);
      if (listeners.size === 1 && loaded !== null) {
        const merged = eitherState(readPersistedState(storage), loaded);
        if (!sameState(merged, loaded)) loaded = merged;
      }
      unwatch ??= storage?.watch?.(savedElsewhere) ?? null;
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || unwatch === null) return;
        unwatch();
        unwatch = null;
      };
    },

    activate(): void {
      const state = getSnapshot();
      if (state.initialized || state.steps.file) return;
      commit({ ...state, initialized: true });
    },

    markStepComplete(step): void {
      const state = getSnapshot();
      if (state.steps[step]) return;
      commit({ ...state, steps: { ...state.steps, [step]: true } });
    },

    dismiss(): void {
      const state = getSnapshot();
      if (state.dismissed) return;
      commit({ ...state, dismissed: true });
    },

    markCompleted(): void {
      const state = getSnapshot();
      if (state.completed) return;
      commit({ ...state, completed: true });
    },
  };
}

export const thisDeviceOnboardingStore: OnboardingCardStore = createOnboardingCardStore(
  localItem(ONBOARDING_CARD_STORAGE_KEY, {
    per: 'app',
    because: 'the checklist for brains kept on this device, whoever is signed in',
  }),
);

export function useOnboardingCardState(store: OnboardingCardStore): OnboardingCardState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

// precedent #project-scope-as-one-unit app-wide: a checklist belongs to a workspace or to this device, so a brain switch leaves it showing.
let checklistsShowing = 0;
const showingListeners = new Set<() => void>();

function changeChecklistsShowing(by: 1 | -1): void {
  checklistsShowing += by;
  for (const listener of showingListeners) listener();
}

export function showOnboardingChecklist(): () => void {
  changeChecklistsShowing(1);
  return () => changeChecklistsShowing(-1);
}

export function onboardingChecklistShowing(): boolean {
  return checklistsShowing > 0;
}

export function useOnboardingChecklistShowing(): boolean {
  return useSyncExternalStore(
    (listener) => {
      showingListeners.add(listener);
      return () => showingListeners.delete(listener);
    },
    onboardingChecklistShowing,
    onboardingChecklistShowing,
  );
}
