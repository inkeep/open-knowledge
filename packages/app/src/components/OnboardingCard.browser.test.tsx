import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkV1UpgradeSnapshot } from '@/lib/desktop-bridge-types';
import {
  createOnboardingCardStore,
  ONBOARDING_CARD_STORAGE_KEY,
  type OnboardingCardStorage,
} from '@/lib/onboarding-card-store';
import { applyV1UpgradeSnapshot, resetV1UpgradeStoreForTests } from '@/lib/v1-upgrade-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OnboardingCardMount } from './OnboardingCard';
import { V1UpgradeCornerToast, V1UpgradeDialogHost } from './V1UpgradeNotice';

function makeSnapshot(overrides: Partial<OkV1UpgradeSnapshot> = {}): OkV1UpgradeSnapshot {
  return {
    availableVersion: '1.0.0',
    proactiveAllowed: true,
    toastDismissed: false,
    canInstallInApp: true,
    autoInstallOnAppQuit: true,
    phase: 'idle',
    progressPercent: null,
    errorCode: null,
    hasGitProjects: false,
    manualDownloadUrl: 'https://openknowledge.com/download',
    migrationGuideUrl: 'https://openknowledge.ai/updates/v1-guide',
    releaseNotesUrl: 'https://openknowledge.ai/updates/v1-notes',
    ...overrides,
  };
}

function memoryStorage(): OnboardingCardStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

function checklistWithFirstFileCreated() {
  const storage = memoryStorage();
  const store = createOnboardingCardStore(storage);
  store.activate(0);
  store.markStepComplete('file');
  return { store, storage };
}

const STEP_LABELS = ['Create your first project', 'Create your first file', 'Ask AI'];

function queryChecklist() {
  return screen.queryByRole('region', { name: 'Get set up' });
}

function checklistProgress() {
  const checklist = screen.getByRole('region', { name: 'Get set up' });
  const completedSteps = within(checklist)
    .getAllByRole('listitem')
    .filter((item) => item.textContent?.startsWith('Completed:'))
    .map((item) => STEP_LABELS.find((label) => item.textContent?.includes(label)));
  return {
    count: within(checklist).getByText(/\/ 3$/).textContent,
    completedSteps,
  };
}

const PROGRESS_WITH_FIRST_FILE = {
  count: '2 / 3',
  completedSteps: ['Create your first project', 'Create your first file'],
};

afterEach(() => {
  resetV1UpgradeStoreForTests();
});

describe('"Get set up" yields to the 1.0 card', () => {
  function renderSidebarChecklistAndCard(store: ReturnType<typeof createOnboardingCardStore>) {
    return renderWithI18n(
      <div>
        <OnboardingCardMount store={store} />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </div>,
    );
  }

  test.for([
    {
      route: "the card's ×",
      takeCardAway: () => userEvent.click(screen.getByTestId('v1-upgrade-toast-close')),
    },
    {
      route: '"Not now" in the dialog',
      takeCardAway: async () => {
        await userEvent.click(screen.getByTestId('v1-upgrade-toast-review'));
        await userEvent.click(await screen.findByRole('button', { name: 'Not now' }));
      },
    },
    {
      route: '1.0 finishing its download',
      takeCardAway: async () => {
        act(() => applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready' })));
      },
    },
  ])(
    'the checklist steps aside while the card is up and returns with its progress after $route',
    async ({ takeCardAway }) => {
      const { store, storage } = checklistWithFirstFileCreated();
      renderSidebarChecklistAndCard(store);
      expect(checklistProgress()).toEqual(PROGRESS_WITH_FIRST_FILE);
      const storedBeforeCard = storage.getItem(ONBOARDING_CARD_STORAGE_KEY);

      act(() => applyV1UpgradeSnapshot(makeSnapshot()));

      expect(screen.getByTestId('v1-upgrade-corner-toast')).not.toBeNull();
      expect(queryChecklist()).toBeNull();
      expect(store.getSnapshot()).toMatchObject({ dismissed: false, completed: false });
      expect(storage.getItem(ONBOARDING_CARD_STORAGE_KEY)).toBe(storedBeforeCard);

      await takeCardAway();

      await screen.findByRole('region', { name: 'Get set up' });
      expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
      expect(checklistProgress()).toEqual(PROGRESS_WITH_FIRST_FILE);
    },
  );

  test.for([
    { state: '1.0 is unknown', snapshot: null },
    { state: 'the card was dismissed', snapshot: makeSnapshot({ toastDismissed: true }) },
    {
      state: 'automatic updates are off',
      snapshot: makeSnapshot({ proactiveAllowed: false }),
    },
    { state: '1.0 has downloaded', snapshot: makeSnapshot({ phase: 'ready' }) },
  ])('the checklist shows as usual when $state', ({ snapshot }) => {
    const { store } = checklistWithFirstFileCreated();
    applyV1UpgradeSnapshot(snapshot);

    renderSidebarChecklistAndCard(store);

    expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
    expect(checklistProgress()).toEqual(PROGRESS_WITH_FIRST_FILE);
  });
});
