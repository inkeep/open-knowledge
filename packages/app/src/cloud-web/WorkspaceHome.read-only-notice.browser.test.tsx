import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
  withWorkspaceAccess,
} from '@/lib/data/settings-api.test-helper';
import type { WorkspaceAccess } from '@/settings/sections/billing-view';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
  textOf,
} from '@/test-utils/live-region-frames.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellQueries } from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

interface HomeCase {
  readonly seed: SettingsApiOptions;
  readonly shows: { readonly role: 'link' | 'heading'; readonly name: RegExp };
}

const LISTED_HOME: SettingsApiOptions = {
  workspaces: [ACME],
  brains: [
    {
      brainId: 'b0000019-0000-4000-8000-000000000000',
      workspaceId: ACME.workspaceId,
      name: 'Handbook',
      alias: 'handbook',
    },
  ],
};
const EMPTY_HOME: SettingsApiOptions = { workspaces: [ACME], brains: [] };

const HOMES = [
  ['listed', { seed: LISTED_HOME, shows: { role: 'link', name: /Handbook/ } }],
  ['empty', { seed: EMPTY_HOME, shows: { role: 'heading', name: /Welcome to OpenKnowledge/ } }],
] as const satisfies readonly (readonly [string, HomeCase])[];

function settledHome({ shows }: HomeCase) {
  return waitFor(
    () => within(screen.getByRole('main')).getByRole(shows.role, { name: shows.name }),
    { timeout: 5000 },
  );
}

const OWNER_NOTICE =
  'This workspace is read-only until it has a subscription. Add a card in Billing to edit.';
const TRIAL_LEFT_MS = 1000;
const DAY = 86_400_000;

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

function accessRegion() {
  return within(screen.getByRole('main')).getByTestId('workspace-access-notice');
}

function setAccess(fake: SettingsApiFake, access: WorkspaceAccess) {
  fake.workspaces = fake.workspaces.map((entry) => withWorkspaceAccess(entry, access));
}

function answerEachListRead(fake: SettingsApiFake, accessFor: (read: number) => WorkspaceAccess) {
  let read = 0;
  const holdNext = () => {
    const held = fake.hold('workspaces.list', { phase: 'request' });
    void held.reached.then(() => {
      setAccess(fake, accessFor(read));
      read += 1;
      holdNext();
      held.release();
    });
  };
  holdNext();
}

interface Trial {
  endsAt: number;
  readsAfterEnd: number;
}

function trialEndingSoonAfterFirstRead(fake: SettingsApiFake): Trial {
  const trial: Trial = { endsAt: Number.POSITIVE_INFINITY, readsAfterEnd: 0 };
  answerEachListRead(fake, (read) => {
    if (read === 0) trial.endsAt = Date.now() + TRIAL_LEFT_MS;
    const readOnlyAt = new Date(trial.endsAt).toISOString();
    if (Date.now() < trial.endsAt) return { state: 'full', readOnlyAt };
    trial.readsAfterEnd += 1;
    return { state: 'read_only', readOnlyAt };
  });
  return trial;
}

const ENDED_AT = '2026-01-31T12:00:00.000Z';

function trialEndedBeforeFirstRead(fake: SettingsApiFake): { readsAfterFirst: number } {
  const reads = { readsAfterFirst: 0 };
  answerEachListRead(fake, (read) => {
    if (read === 0) return { state: 'full', readOnlyAt: ENDED_AT };
    reads.readsAfterFirst += 1;
    return { state: 'read_only', readOnlyAt: ENDED_AT };
  });
  return reads;
}

function mountedAccessRegion() {
  return waitFor(accessRegion, { timeout: 5000 });
}

function gapBefore(element: HTMLElement): number {
  const parent = element.parentElement;
  if (parent === null) throw new Error('the element has no parent');
  const style = getComputedStyle(parent);
  const contentTop =
    parent.getBoundingClientRect().top +
    Number.parseFloat(style.borderTopWidth) +
    Number.parseFloat(style.paddingTop);
  return element.getBoundingClientRect().top - contentTop;
}

describe('the read-only notice on a workspace Home that is open when the trial ends', () => {
  test.each(HOMES)(
    'the %s Home reads the workspace again at the read-only time and announces the notice',
    async (_kind, home) => {
      let trial: Trial = { endsAt: Number.POSITIVE_INFINITY, readsAfterEnd: 0 };
      const events = recordLiveRegions();
      const { shownAt } = renderCloudWebAt('/acme', home.seed, undefined, (seeded) => {
        trial = trialEndingSoonAfterFirstRead(seeded);
      });
      await shownAt('/acme');
      await settledHome(home);
      const region = await mountedAccessRegion();

      await waitFor(() => expect(region.textContent).toContain(OWNER_NOTICE), {
        timeout: TRIAL_LEFT_MS + 5000,
      });
      expect(trial.readsAfterEnd).toBeGreaterThan(0);
      expect(accessRegion()).toBe(region);
      expect(arrivalOf(events(), region, textOf(region))).toBe(AFTER_EMPTY_FRAME);
    },
  );
});

describe('the read-only notice on a workspace Home left open until its read-only time is near', () => {
  test('waits for the read-only time from a later read of the same answer and announces the notice', async () => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const [, home] = HOMES[0];
    const readOnlyAt = Date.now() + 30 * DAY;
    const reads: number[] = [];
    const { shownAt } = renderCloudWebAt('/acme', home.seed, undefined, (seeded) => {
      answerEachListRead(seeded, () => {
        reads.push(Date.now());
        const at = new Date(readOnlyAt).toISOString();
        return Date.now() < readOnlyAt
          ? { state: 'full', readOnlyAt: at }
          : { state: 'read_only', readOnlyAt: at };
      });
    });
    await shownAt('/acme');
    await settledHome(home);
    const region = await mountedAccessRegion();
    expect(region.textContent).toBe('');

    vi.setSystemTime(readOnlyAt - TRIAL_LEFT_MS);
    const readsBefore = reads.length;
    await act(() =>
      queryClient.refetchQueries({
        queryKey: shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces().queryKey,
        exact: true,
      }),
    );
    expect(reads.length).toBeGreaterThan(readsBefore);
    expect(reads.at(-1)).toBeLessThan(readOnlyAt);

    await waitFor(() => expect(region.textContent).toContain(OWNER_NOTICE), {
      timeout: TRIAL_LEFT_MS + 5000,
    });
    expect(reads.at(-1)).toBeGreaterThanOrEqual(readOnlyAt);
  });
});

describe('the read-only notice on a workspace Home whose listed access is past its read-only time', () => {
  test.each(HOMES)(
    'the %s Home reads the workspace again at once and announces the notice',
    async (_kind, home) => {
      let reads = { readsAfterFirst: 0 };
      const events = recordLiveRegions();
      const { shownAt } = renderCloudWebAt('/acme', home.seed, undefined, (seeded) => {
        reads = trialEndedBeforeFirstRead(seeded);
      });
      await shownAt('/acme');
      await settledHome(home);
      const region = await mountedAccessRegion();

      await waitFor(() => expect(region.textContent).toContain(OWNER_NOTICE), { timeout: 5000 });
      expect(reads.readsAfterFirst).toBeGreaterThan(0);
      expect(accessRegion()).toBe(region);
      expect(arrivalOf(events(), region, textOf(region))).toBe(AFTER_EMPTY_FRAME);
    },
  );
});

describe('the read-only notice region on a Home with full access', () => {
  test.each(HOMES)('stays exposed but takes no space on the %s Home', async (_kind, home) => {
    const { shownAt } = renderCloudWebAt('/acme', home.seed);
    await shownAt('/acme');
    await settledHome(home);
    const region = accessRegion();
    expect(region.textContent).toBe('');
    const next = region.nextElementSibling;
    if (!(next instanceof HTMLElement)) throw new Error('nothing follows the notice region');

    expect(region.checkVisibility({ checkVisibilityCSS: true })).toBe(true);
    expect(region.getBoundingClientRect().height).toBe(0);
    expect(gapBefore(next)).toBe(0);
  });

  test.each(HOMES)(
    'pushes what follows down once the %s Home shows the notice',
    async (_kind, home) => {
      const { shownAt } = renderCloudWebAt('/acme', {
        ...home.seed,
        workspaces: [
          { ...ACME, access: { state: 'read_only', readOnlyAt: '2027-01-31T12:00:00.000Z' } },
        ],
      });
      await shownAt('/acme');
      await settledHome(home);
      await waitFor(() => expect(accessRegion().textContent).toContain(OWNER_NOTICE));
      const region = accessRegion();
      const next = region.nextElementSibling;
      if (!(next instanceof HTMLElement)) throw new Error('nothing follows the notice region');

      expect(gapBefore(next)).toBeGreaterThan(region.getBoundingClientRect().height);
    },
  );
});
