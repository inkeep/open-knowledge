import { describe, expect, test } from 'vitest';
import {
  createOnboardingCardStore,
  isOnboardingChecklistOpen,
  type OnboardingCardStorage,
} from './onboarding-card-store.ts';

function savedAs(initial: string | null = null) {
  let saved = initial;
  return {
    read: () => saved,
    write: (value) => {
      saved = value;
      return true;
    },
  } satisfies OnboardingCardStorage;
}

function watchedStorage() {
  let saved: string | null = null;
  const watchers = new Set<(value: string | null) => void>();
  const storage = {
    read: () => saved,
    write: (value: string) => {
      saved = value;
      return true;
    },
    watch: (onChange: (value: string | null) => void) => {
      watchers.add(onChange);
      return () => {
        watchers.delete(onChange);
      };
    },
  } satisfies OnboardingCardStorage;
  const announce = () => {
    for (const watcher of watchers) watcher(saved);
  };
  return { storage, announce, watchers };
}

describe('what is saved', () => {
  test('a checklist saved before brains were tracked keeps its progress, Ask AI counting as Use with agents', () => {
    const store = createOnboardingCardStore(
      savedAs(
        JSON.stringify({
          initialized: true,
          steps: { file: true, askedAi: true },
          fileBaseline: 3,
          dismissed: true,
          completed: false,
        }),
      ),
    );
    expect(store.getSnapshot()).toEqual({
      initialized: true,
      steps: { brain: false, file: true, invited: false, usedAgents: true },
      dismissed: true,
      completed: false,
    });
  });

  test.for(['{not valid json', '"a string"', '{"initialized":"yes","steps":null}'])(
    'an unreadable save %s starts over',
    (raw) => {
      const store = createOnboardingCardStore(savedAs(raw));
      expect(isOnboardingChecklistOpen(store.getSnapshot())).toBe(false);
      store.activate();
      expect(isOnboardingChecklistOpen(store.getSnapshot())).toBe(true);
    },
  );

  test('a step saved in one window keeps what another window saved since this one loaded', () => {
    const storage = savedAs();
    const here = createOnboardingCardStore(storage);
    here.activate();
    const elsewhere = createOnboardingCardStore(storage);
    elsewhere.dismiss();
    elsewhere.markStepComplete('usedAgents');

    here.markStepComplete('brain');

    expect(createOnboardingCardStore(storage).getSnapshot()).toEqual({
      initialized: true,
      steps: { brain: true, file: false, invited: false, usedAgents: true },
      dismissed: true,
      completed: false,
    });
  });

  test('a save from another window shows here without reloading', () => {
    const { storage, announce, watchers } = watchedStorage();
    const here = createOnboardingCardStore(storage);
    here.activate();
    let heard = 0;
    const stop = here.subscribe(() => {
      heard += 1;
    });
    createOnboardingCardStore(storage).dismiss();

    announce();

    expect(heard).toBe(1);
    expect(here.getSnapshot().dismissed).toBe(true);
    stop();
    expect(watchers.size).toBe(0);
  });

  test('a save from another window while nothing was watching shows once something watches again', () => {
    const { storage } = watchedStorage();
    const here = createOnboardingCardStore(storage);
    here.activate();
    here.subscribe(() => {})();
    createOnboardingCardStore(storage).dismiss();

    here.subscribe(() => {});

    expect(here.getSnapshot().dismissed).toBe(true);
  });

  test('watching again with nothing saved elsewhere keeps the same snapshot, so a mounting checklist renders once', () => {
    const { storage } = watchedStorage();
    const here = createOnboardingCardStore(storage);
    here.activate();
    here.subscribe(() => {})();
    const before = here.getSnapshot();

    here.subscribe(() => {});

    expect(here.getSnapshot()).toBe(before);
  });

  test('progress, a dismissal and a finished checklist outlive the store', () => {
    const storage = savedAs();
    const first = createOnboardingCardStore(storage);
    first.activate();
    first.markStepComplete('brain');
    const second = createOnboardingCardStore(storage);
    expect(second.getSnapshot()).toEqual(first.getSnapshot());
    second.dismiss();
    second.markCompleted();
    const third = createOnboardingCardStore(storage).getSnapshot();
    expect(third.dismissed).toBe(true);
    expect(third.completed).toBe(true);
  });

  test('progress is kept for the page when nothing can be saved', () => {
    const store = createOnboardingCardStore(undefined);
    store.activate();
    store.markStepComplete('file');
    expect(store.getSnapshot().steps.file).toBe(true);
  });
});

describe('whether the checklist is open', () => {
  test('it opens once activated, and dismissing or finishing closes it', () => {
    const dismissed = createOnboardingCardStore(savedAs());
    expect(isOnboardingChecklistOpen(dismissed.getSnapshot())).toBe(false);
    dismissed.activate();
    expect(isOnboardingChecklistOpen(dismissed.getSnapshot())).toBe(true);
    dismissed.dismiss();
    expect(isOnboardingChecklistOpen(dismissed.getSnapshot())).toBe(false);

    const finished = createOnboardingCardStore(savedAs());
    finished.activate();
    finished.markCompleted();
    expect(isOnboardingChecklistOpen(finished.getSnapshot())).toBe(false);
  });

  test('a place already known to have files never opens it', () => {
    const store = createOnboardingCardStore(savedAs());
    store.markStepComplete('file');
    store.activate();
    expect(isOnboardingChecklistOpen(store.getSnapshot())).toBe(false);
  });
});

describe('subscribers', () => {
  test('hear a change once, hear nothing when nothing changes, and stop when they leave', () => {
    const store = createOnboardingCardStore(savedAs());
    let heard = 0;
    const leave = store.subscribe(() => {
      heard += 1;
    });
    store.markStepComplete('usedAgents');
    store.markStepComplete('usedAgents');
    expect(heard).toBe(1);
    const snapshot = store.getSnapshot();
    expect(store.getSnapshot()).toBe(snapshot);
    leave();
    store.dismiss();
    expect(heard).toBe(1);
  });
});
