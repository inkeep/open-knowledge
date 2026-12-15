import { PAGE_LIMIT_MAX } from '@inkeep/openknowledge-core/public-api';
import { screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOperation,
  type SettingsApiSpaceAsset,
  type SettingsApiSpaceDocument,
  type SettingsApiSpaceSeed,
  type SettingsApiStoredBytes,
  type SettingsApiTrashEntry,
  type SettingsApiTrashSeed,
  type SettingsApiUsageLimits,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import {
  BRAIN_SPACE_ITEMS_LIMIT,
  brainSpaceKey,
  brainStorageUsageOptions,
} from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { BrainStorageSection } from './BrainStorageSection';

const GB = 1_000_000_000;
const MB = 1_000_000;
const WORKSPACE_ID = 'ws_acme';
const OTHER_BRAINS_ID = '1f7c3a9e-5d2b-4e8f-a6c0-9b4d2e1f3a5c';
const BRAIN_PATH = '/acme/research';
const RESEARCH: SettingsApiBrainSeed = {
  brainId: '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a',
  workspaceId: WORKSPACE_ID,
  name: 'Research',
  alias: 'research',
  role: 'editor',
};
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: WORKSPACE_ID,
  brainId: RESEARCH.brainId,
  brainPath: BRAIN_PATH,
};

let itemIds = 0;

function nextItemId(): string {
  itemIds += 1;
  return `00000000-0000-4000-8000-${String(itemIds).padStart(12, '0')}`;
}

function item(
  path: string,
  bytes: number,
  historyBytes = 0,
): SettingsApiSpaceDocument & SettingsApiSpaceAsset {
  return { id: nextItemId(), path, bytes, historyBytes, createdAt: '2026-10-01T12:00:00.000Z' };
}

const FILES = [
  item('research/customer-notes.md', 120 * MB, 1800 * MB),
  item('research/interviews/log.md', 300 * MB, 1200 * MB),
  item('research/metrics.md', 100 * MB, 900 * MB),
  item('research/competitors.mdx', 60 * MB, 700 * MB),
  item('research/roadmap.md', 40 * MB, 500 * MB),
  item('research/glossary.md', 20 * MB, 200 * MB),
  item('research/archive/2025.md', 10 * MB, 90 * MB),
];
const ASSETS = [item('assets/demo.mp4', 800 * MB, 100 * MB), item('assets/diagram.png', 4 * MB)];

const SPACE: SettingsApiSpaceSeed = {
  space: {
    state: 'ok',
    usedBytes: 8_900_000_000,
    sampledAt: '2026-11-13T12:00:00.000Z',
    stopBytes: 9_500_000_000,
    warnAtBytes: 8_500_000_000,
    resumeBelowBytes: null,
    breakdown: {
      textBytes: 1_200_000_000,
      historyBytes: 6_900_000_000,
      trashBytes: 0,
      otherBytes: 830_000_000,
    },
  },
  documents: FILES,
  assets: ASSETS,
};

interface WorkspaceUsageSeed {
  readonly limits: SettingsApiUsageLimits;
  readonly total: Required<SettingsApiStoredBytes>;
}

const WORKSPACE_USAGE: WorkspaceUsageSeed = {
  limits: { documentStorage: 10 * GB, assetStorage: 25 * GB },
  total: { text: 3.4 * GB, files: 18.2 * GB },
};

const COUNTED: SettingsApiStoredBytes = { text: 1.2 * GB, files: 4.62 * GB };

function percentOf(bytes: number, of: number): string {
  return `${(bytes / of) * 100}%`;
}

function segmentWidths(meter: HTMLElement): [string | null, string][] {
  return [...meter.querySelectorAll<HTMLElement>('[data-segment]')].map((segment) => [
    segment.getAttribute('data-segment'),
    segment.style.getPropertyValue('--segment-width'),
  ]);
}

function segmentColor(meter: HTMLElement, key: string): string {
  const segment = meter.querySelector(`[data-segment="${key}"]`);
  if (segment === null) throw new Error(`no ${key} segment`);
  return getComputedStyle(segment).backgroundColor;
}

function legendItem(meter: HTMLElement, key: string): HTMLElement {
  const item = meter.querySelector<HTMLElement>(`[data-legend="${key}"]`);
  if (item === null) throw new Error(`no ${key} legend item`);
  return item;
}

function legendItems(meter: HTMLElement): (string | null)[][] {
  return [...meter.querySelectorAll('[data-legend]')].map((item) => [
    item.getAttribute('data-legend'),
    ...[...item.children].map((part) => part.textContent).filter((text) => text !== ''),
  ]);
}

function shownValue(meter: HTMLElement): string | null {
  return meter.querySelector('[data-meter-value]')?.textContent ?? null;
}

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

function mountStorage({
  brain: seeded = RESEARCH,
  space = SPACE,
  usage = WORKSPACE_USAGE,
  listed = true,
  trash,
}: {
  readonly brain?: SettingsApiBrainSeed;
  readonly space?: SettingsApiSpaceSeed;
  readonly usage?: WorkspaceUsageSeed;
  readonly listed?: boolean;
  readonly trash?: SettingsApiTrashSeed;
} = {}) {
  const brain = { text: seeded.storedBytes?.text ?? 0, files: seeded.storedBytes?.files ?? 0 };
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainStorageSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          workspaceStorageLink={<a href="/acme/~/settings/storage">View</a>}
          fileLink={(hash) => <FileAnchor href={`${BRAIN_PATH}/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Retry</Button>
            </div>
          )}
        />
      ),
    {
      brainPath: BRAIN_PATH,
      workspaces: listed
        ? [
            {
              workspaceId: WORKSPACE_ID,
              name: 'Acme',
              alias: 'acme',
              role: 'owner',
              usageLimits: usage.limits,
            },
          ]
        : [],
      brains: [seeded],
      privateBrains: [
        {
          brainId: OTHER_BRAINS_ID,
          workspaceId: WORKSPACE_ID,
          storedBytes: {
            text: usage.total.text - brain.text,
            files: usage.total.files - brain.files,
          },
        },
      ],
      space: { [seeded.brainId]: space },
      ...(trash === undefined ? {} : { trash: { [seeded.brainId]: trash } }),
    },
  );
}

function region(name: string): Promise<HTMLElement> {
  return screen.findByRole('region', { name });
}

async function itemNames(name = 'Largest documents'): Promise<string[]> {
  const table = await screen.findByRole('table', { name });
  return within(table)
    .getAllByRole('button', { name: /^Actions for / })
    .map((button) => button.getAttribute('aria-label')?.replace('Actions for ', '') ?? '');
}

function sent(fake: SettingsApiFake, operation: SettingsApiOperation) {
  return fake.requests.filter((request) => request.operation === operation);
}

function operationsAfter(fake: SettingsApiFake, index: number): SettingsApiOperation[] {
  return fake.requests.slice(index).map((request) => request.operation);
}

function actionsFor(path: string): Promise<HTMLElement> {
  return screen.findByRole('button', { name: `Actions for ${path}` });
}

async function openMenu(h: ReturnType<typeof mountStorage>, path: string) {
  const brain = settingsKeys(SETTINGS_API_ACCOUNT.userId).brain(RESEARCH.brainId);
  await vi.waitFor(() => expect(h.queries.getQueryState(brain)?.status).toBe('success'));
  await h.user.click(await actionsFor(path));
  return screen.findByRole('menu');
}

async function moveToTrash(h: ReturnType<typeof mountStorage>, path: string) {
  await h.user.click(
    within(await openMenu(h, path)).getByRole('menuitem', { name: 'Move to Trash' }),
  );
}

async function confirmPermanentDelete(h: ReturnType<typeof mountStorage>, path: string) {
  await h.user.click(
    within(await openMenu(h, path)).getByRole('menuitem', { name: 'Permanently delete' }),
  );
  const dialog = await screen.findByRole('alertdialog', { name: `Permanently delete ${path}?` });
  await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));
  return dialog;
}

function filler(count: number): SettingsApiSpaceDocument[] {
  return Array.from({ length: count }, (_, index) => item(`research/notes/${index}.md`, MB));
}

describe('brain capacity', () => {
  test('shows used of the limit in one meter, and the four parts with their sizes in order', async () => {
    mountStorage();
    const section = await region('Brain capacity');

    const meter = await within(section).findByRole('meter', { name: 'Used' });
    expect(meter.getAttribute('aria-valuetext')).toBe(
      '8.9 GB of 9.5 GB: Documents 1.2 GB, History 6.9 GB, Trash 0 B, Other 830 MB',
    );
    expect(section.textContent).toContain('8.9 GB of 9.5 GB');
    expect(section.textContent).toContain(
      "Each brain can hold up to 9.5 GB. This limit is separate from Acme's plan and cannot be raised.",
    );
    const rows = [...section.querySelectorAll('[data-segment]')].map((segment) =>
      segment.getAttribute('data-segment'),
    );
    expect(rows).toEqual(['files', 'history', 'other']);
    for (const [label, description, size] of [
      ['Documents', 'Pages and other editable files', '1.2 GB'],
      ['History', 'Earlier versions of files', '6.9 GB'],
      ['Trash', 'Deleted files and their history', '0 B'],
      ['Other', 'Comments, links, search and other brain data', '830 MB'],
    ] as const) {
      const row = within(section).getByText(description).parentElement?.parentElement;
      expect(row?.textContent).toBe(`${label}${description}${size}`);
    }
  });

  test('asks for the breakdown, which the banner read does not', async () => {
    const h = mountStorage();
    await within(await region('Brain capacity')).findByRole('meter');
    expect(
      sent(h.fake, 'brains.space.get').map((request) => request.params.includeBreakdown),
    ).toEqual(['true']);
  });

  test('a brain at its upload warning is told so above the capacity card', async () => {
    mountStorage({
      brain: { ...RESEARCH, usage: { usedBytes: 90e9, limitBytes: 100e9, warnAtBytes: 90e9 } },
    });
    const section = await region('Brain capacity');
    expect((await within(section).findByRole('status')).textContent).toContain(
      'This brain is close to the 100 GB brain storage limit',
    );
  });

  test('a brain at its upload limit gets an alert that new uploads are refused', async () => {
    mountStorage({
      brain: { ...RESEARCH, usage: { usedBytes: 100e9, limitBytes: 100e9, warnAtBytes: 90e9 } },
    });
    const alert = await within(await region('Brain capacity')).findByRole('alert');
    expect(alert.textContent).toContain('This brain has reached the 100 GB brain storage limit');
    expect(alert.textContent).toContain('New uploads are refused.');
  });

  test('a brain one byte under its upload warning shows no upload notice', async () => {
    const h = mountStorage({
      brain: {
        ...RESEARCH,
        usage: { usedBytes: 90e9 - 1, limitBytes: 100e9, warnAtBytes: 90e9 },
      },
    });
    const section = await region('Brain capacity');
    await within(section).findByRole('meter', { name: 'Used' });
    await vi.waitFor(() =>
      expect(h.queries.getQueryState(brainStorageUsageOptions(SCOPE).queryKey)?.status).toBe(
        'success',
      ),
    );
    expect(within(section).queryByRole('status')).toBeNull();
    expect(within(section).queryByRole('alert')).toBeNull();
  });

  test.each([
    {
      state: 'full' as const,
      usedBytes: 8_900_000_000,
      role: 'alert',
      text: "This brain is full. Keep this window open so you don't lose unsaved changes.",
    },
    {
      state: 'near_full' as const,
      usedBytes: 8_400_000_000,
      role: 'status',
      text: 'This brain is 88% full.',
    },
  ])(
    'a $state brain says so below the size where that state begins',
    async ({ state, usedBytes, role, text }) => {
      mountStorage({
        space: {
          ...SPACE,
          space: { ...SPACE.space, state, usedBytes, resumeBelowBytes: 8_000_000_000 },
        },
      });
      const section = await region('Brain capacity');
      const notice = await within(section).findByRole(role);
      await vi.waitFor(() => expect(notice.textContent).toContain(text));
    },
  );

  test('a brain in a state this version does not know says how full it is', async () => {
    mountStorage({
      space: {
        ...SPACE,
        space: {
          ...SPACE.space,
          state: 'readOnly',
          usedBytes: 8_400_000_000,
          resumeBelowBytes: 8_000_000_000,
        },
      },
    });
    const section = await region('Brain capacity');
    const notice = await within(section).findByRole('status');
    await vi.waitFor(() => expect(notice.textContent).toContain('This brain is 88% full.'));
    expect(within(section).queryByRole('alert')).toBeNull();
  });

  test.each([
    {
      state: 'full' as const,
      usedBytes: 8_900_000_000,
      role: 'alert',
      text: 'This brain is full. Ask a brain Owner or Editor to free space.',
    },
    {
      state: 'near_full' as const,
      usedBytes: 8_400_000_000,
      role: 'status',
      text: 'This brain is 88% full.',
    },
  ])(
    'a viewer of a $state brain is told so without advice for editors',
    async ({ state, usedBytes, role, text }) => {
      const h = mountStorage({
        brain: { ...RESEARCH, role: 'viewer' },
        space: {
          ...SPACE,
          space: { ...SPACE.space, state, usedBytes, resumeBelowBytes: 8_000_000_000 },
        },
      });
      const section = await region('Brain capacity');
      const notice = await within(section).findByRole(role);
      const brain = settingsKeys(SETTINGS_API_ACCOUNT.userId).brain(RESEARCH.brainId);
      await vi.waitFor(() => expect(h.queries.getQueryState(brain)?.status).toBe('success'));
      expect(notice.textContent).toBe(text);
    },
  );
});

describe('workspace capacity', () => {
  test('shows documents and assets against the plan with a way to workspace storage, from the workspace and brain usage', async () => {
    const h = mountStorage();
    const section = await region('Workspace capacity');
    expect(await within(section).findByRole('meter', { name: 'Documents' })).toBeTruthy();
    expect(within(section).getByRole('meter', { name: 'Assets' })).toBeTruthy();
    expect(section.textContent).toContain('3.4 GB of 10 GB');
    expect(section.textContent).toContain('18.2 GB of 25 GB');
    expect(section.textContent).toContain(
      'Shared by every brain in Acme. Only current documents and assets count, not history or trash.',
    );
    expect(within(section).getByRole('link', { name: 'View' })).toBeTruthy();
    expect(sent(h.fake, 'workspaces.get').map((request) => request.params)).toContainEqual({
      workspaceId: WORKSPACE_ID,
      includeUsage: 'true',
    });
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.get').map((request) => request.params.includeUsage)).toContain(
        'true',
      ),
    );
    expect(
      h.fake.requests.filter((request) =>
        /\/storage(\/brains)?$/.test(new URL(request.url, window.location.origin).pathname),
      ),
    ).toEqual([]);
  });

  test('a failed workspace usage read fails only Workspace capacity, and Retry shows it', async () => {
    const h = mountStorage();
    h.fake.setUsageUnavailable(WORKSPACE_ID, true);
    const failed = await region('Workspace capacity');
    const alert = await within(failed).findByRole('alert', undefined, { timeout: 4000 });
    for (const other of ['Brain capacity', 'Largest items'])
      expect(within(await region(other)).queryByText('unavailable')).toBeNull();
    h.fake.setUsageUnavailable(WORKSPACE_ID, false);
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(within(failed).queryByText('unavailable')).toBeNull());
    expect(within(failed).queryByRole('alert')).toBeNull();
    expect(await within(failed).findByRole('meter', { name: 'Documents' })).toBeTruthy();
  });

  test.each([
    ['brains.space.get', 'Brain capacity'],
    ['brains.space.documents.list', 'Largest items'],
  ] as const)('a failed %s read fails only %s, and Retry shows it', async (operation, name) => {
    const h = mountStorage();
    h.fake.failNext(operation, { status: 500 });
    const failed = await region(name);
    const alert = await within(failed).findByRole('alert');
    for (const other of ['Brain capacity', 'Workspace capacity', 'Largest items'].filter(
      (title) => title !== name,
    ))
      expect(within(await region(other)).queryByText('unavailable')).toBeNull();
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(within(failed).queryByText('unavailable')).toBeNull());
    expect(within(failed).queryByRole('alert')).toBeNull();
  });

  test('each meter shows the workspace total, with this brain and other brains in a legend under the bar', async () => {
    mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    const assets = within(section).getByRole('meter', { name: 'Assets' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '1.2 GB'],
      ['rest', 'Other brains', '2.2 GB'],
    ]);
    expect(legendItems(assets)).toEqual([
      ['brain', 'This brain', '4.6 GB'],
      ['rest', 'Other brains', '13.6 GB'],
    ]);
    expect(within(section).queryByText(/This brain:/)).toBeNull();
    expect(shownValue(files)).toBe('3.4 GB of 10 GB');
    expect(files.getAttribute('aria-valuetext')).toBe(
      '3.4 GB of 10 GB, this brain 1.2 GB, other brains 2.2 GB',
    );
    expect(assets.getAttribute('aria-valuetext')).toBe(
      '18.2 GB of 25 GB, this brain 4.6 GB, other brains 13.6 GB',
    );
    expect(segmentWidths(files)).toEqual([
      ['brain', percentOf(1.2 * GB, 10 * GB)],
      ['rest', percentOf(3.4 * GB - 1.2 * GB, 10 * GB)],
    ]);
    expect(segmentWidths(assets)).toEqual([
      ['brain', percentOf(4.62 * GB, 25 * GB)],
      ['rest', percentOf(18.2 * GB - 4.62 * GB, 25 * GB)],
    ]);
    for (const meter of [files, assets]) {
      expect(segmentColor(meter, 'rest')).not.toBe(segmentColor(meter, 'brain'));
      for (const key of ['brain', 'rest']) {
        const swatch = legendItem(meter, key).firstElementChild;
        expect(swatch === null ? null : getComputedStyle(swatch).backgroundColor).toBe(
          segmentColor(meter, key),
        );
      }
      const brainSize = legendItem(meter, 'brain').lastElementChild;
      const restSize = legendItem(meter, 'rest').lastElementChild;
      expect(brainSize === null ? null : getComputedStyle(brainSize).fontWeight).toBe('500');
      expect(restSize === null ? null : getComputedStyle(restSize).fontWeight).toBe('400');
    }
  });

  test('a brain that has not counted itself yet shows 0 as its share, and the rest as other brains', async () => {
    mountStorage();
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '0 B'],
      ['rest', 'Other brains', '3.4 GB'],
    ]);
    expect(files.getAttribute('aria-valuetext')).toBe(
      '3.4 GB of 10 GB, this brain 0 B, other brains 3.4 GB',
    );
    expect(within(section).queryByText(/Not counted yet/)).toBeNull();
  });

  test.each([
    ['failed', 'error'],
    ['still loading', 'pending'],
  ] as const)(
    'while the read of this brain has %s, the bar is one workspace segment with no legend',
    async (state, status) => {
      const h = mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
      const first = h.fake.hold('brains.get', { phase: 'request' });
      const second = h.fake.hold('brains.get', { phase: 'request' });
      onTestFinished(() => {
        first.release();
        second.release();
      });
      const [reached] = await Promise.all([first.reached, second.reached]);
      const [usageRead, plainRead] =
        reached.params.includeUsage === 'true' ? [first, second] : [second, first];
      const brainUsage = settingsKeys(SETTINGS_API_ACCOUNT.userId).brainUsage(RESEARCH.brainId);
      if (state === 'failed') {
        h.fake.failNext('brains.get', { status: 404 });
        usageRead.release();
        await vi.waitFor(() => expect(h.queries.getQueryState(brainUsage)?.status).toBe(status));
      }
      plainRead.release();
      await vi.waitFor(() => expect(h.queries.getQueryState(brainUsage)?.status).toBe(status));
      const section = await region('Workspace capacity');
      const files = await within(section).findByRole('meter', { name: 'Documents' });
      expect(shownValue(files)).toBe('3.4 GB of 10 GB');
      expect(files.getAttribute('aria-valuetext')).toBe('3.4 GB of 10 GB');
      expect(segmentWidths(files)).toEqual([['rest', percentOf(3.4 * GB, 10 * GB)]]);
      expect(section.querySelector('[data-legend]')).toBeNull();
      expect(within(section).queryByText(/This brain/)).toBeNull();
      expect(within(section).queryByRole('alert')).toBeNull();
    },
  );

  test('a workspace over its plan keeps the overage badge beside the value, and the legend', async () => {
    mountStorage({
      brain: { ...RESEARCH, storedBytes: COUNTED },
      usage: { ...WORKSPACE_USAGE, total: { ...WORKSPACE_USAGE.total, text: 11 * GB } },
    });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(shownValue(files)).toBe('11 GB of 10 GB1 GB over');
    expect(legendItems(files)).toEqual([
      ['brain', 'This brain', '1.2 GB'],
      ['rest', 'Other brains', '9.8 GB'],
    ]);
    expect(files.getAttribute('aria-valuetext')).toBe(
      '11 GB of 10 GB, 1 GB over the plan, this brain 1.2 GB, other brains 9.8 GB',
    );
    expect(segmentWidths(files)).toEqual([
      ['brain', percentOf(1.2 * GB, 11 * GB)],
      ['rest', percentOf(11 * GB - 1.2 * GB, 11 * GB)],
    ]);
  });

  test('a plan with no limit shows what is used, with no bar and no legend', async () => {
    const h = mountStorage({
      brain: { ...RESEARCH, storedBytes: COUNTED },
      usage: { ...WORKSPACE_USAGE, limits: { ...WORKSPACE_USAGE.limits, assetStorage: null } },
    });
    const section = await region('Workspace capacity');
    const files = await within(section).findByRole('meter', { name: 'Documents' });
    await vi.waitFor(() => expect(legendItems(files)).toHaveLength(2));
    expect(
      h.queries.getQueryState(
        settingsKeys(SETTINGS_API_ACCOUNT.userId).brainUsage(RESEARCH.brainId),
      )?.status,
    ).toBe('success');
    const assets = within(section).getByRole('meter', { name: 'Assets' });
    expect(shownValue(assets)).toBe('18.2 GB used');
    expect(assets.getAttribute('aria-valuetext')).toBe('18.2 GB used, no limit');
    expect(segmentWidths(assets)).toEqual([]);
    expect(legendItems(assets)).toEqual([]);
  });

  test('at phone width the legend wraps inside its row with no horizontal scroll', async () => {
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(390, 844);
    mountStorage({ brain: { ...RESEARCH, storedBytes: COUNTED } });
    const section = await region('Workspace capacity');
    const assets = await within(section).findByRole('meter', { name: 'Assets' });
    await vi.waitFor(() => expect(legendItems(assets)).toHaveLength(2));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );
    const row = assets.getBoundingClientRect();
    for (const item of assets.querySelectorAll('[data-legend]')) {
      const box = item.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(row.left);
      expect(box.right).toBeLessThanOrEqual(row.right);
    }
  });

  test('is left out for a reader who does not belong to the workspace', async () => {
    const h = mountStorage({ listed: false });
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'workspaces.get').filter(
          (request) =>
            request.params.workspaceId === WORKSPACE_ID && request.params.includeUsage === 'true',
        ).length,
      ).toBeGreaterThan(0),
    );
    await within(await region('Brain capacity')).findByRole('meter');
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Workspace capacity' })).toBeNull(),
    );
    expect(await region('Largest items')).toBeTruthy();
  });
});

describe('largest items', () => {
  test('lists the five largest documents with their size and history, and Show more reveals the rest', async () => {
    const h = mountStorage();
    expect(await itemNames()).toEqual([
      'research/customer-notes.md',
      'research/interviews/log.md',
      'research/metrics.md',
      'research/competitors.mdx',
      'research/roadmap.md',
    ]);
    const table = screen.getByRole('table', { name: 'Largest documents' });
    expect(within(table).getByText('customer-notes')).toBeVisible();
    expect(within(table).getByText('research/customer-notes.md')).toBeVisible();
    expect(within(table).getByText('1.9 GB')).toBeVisible();

    await h.user.click(screen.getByRole('button', { name: 'Show more documents' }));

    expect(await itemNames()).toHaveLength(FILES.length);
    expect(screen.queryByRole('button', { name: 'Show more documents' })).toBeNull();
    expect(document.activeElement?.textContent).toBe('glossary');
  });

  test('Show more moves focus once, and a later change to the list leaves it where it is', async () => {
    const h = mountStorage();
    await itemNames();
    await h.user.click(screen.getByRole('button', { name: 'Show more documents' }));
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('glossary'));

    h.fake.space.get(RESEARCH.brainId)?.documents.splice(0, 1);
    await h.queries.invalidateQueries({ queryKey: brainSpaceKey(SCOPE) });

    await vi.waitFor(async () =>
      expect(await itemNames()).not.toContain('research/customer-notes.md'),
    );
    expect(document.activeElement?.textContent).toBe('glossary');
  });

  test('the toggle switches to assets', async () => {
    const h = mountStorage();
    await itemNames();
    expect(sent(h.fake, 'brains.space.assets.list')).toHaveLength(0);
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4', 'assets/diagram.png']);
    expect(screen.queryByRole('button', { name: 'Show more assets' })).toBeNull();
    expect(sent(h.fake, 'brains.space.documents.list')).toHaveLength(1);
    expect(sent(h.fake, 'brains.space.assets.list')).toHaveLength(1);
  });

  test('a brain with no assets says so', async () => {
    const h = mountStorage({ space: { ...SPACE, assets: [] } });
    await itemNames();
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await screen.findByText('No assets yet')).toBeVisible();
  });

  test('Open links to the document or the asset', async () => {
    const h = mountStorage();
    await itemNames();
    const file = within(await openMenu(h, 'research/interviews/log.md')).getByRole('menuitem', {
      name: 'Open',
    });
    expect(file.getAttribute('href')).toBe(`${BRAIN_PATH}/#/research/interviews/log.md`);
    await h.user.keyboard('{Escape}');
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    await itemNames('Largest assets');
    const asset = within(await openMenu(h, 'assets/demo.mp4')).getByRole('menuitem', {
      name: 'Open',
    });
    expect(asset.getAttribute('href')).toBe(
      `${BRAIN_PATH}/${hashFromAssetPath('assets/demo.mp4')}`,
    );
  });

  test('Move to Trash deletes the path into the trash and refreshes the space and the list', async () => {
    const h = mountStorage();
    await itemNames();
    const before = h.fake.requests.length;
    await moveToTrash(h, 'research/metrics.md');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    const after = operationsAfter(h.fake, before);
    expect(after[0]).toBe('brains.documents.delete');
    expect(after).toEqual(
      expect.arrayContaining(['brains.space.get', 'brains.space.documents.list']),
    );
    const metrics = FILES.find((file) => file.path === 'research/metrics.md');
    expect(sent(h.fake, 'brains.documents.delete').map((request) => request.params)).toEqual([
      { brainId: RESEARCH.brainId, documentId: metrics?.id },
    ]);
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries.map((entry) => entry.path)).toEqual([
      'research/metrics.md',
    ]);
  });

  test('a move to the trash takes its row out at once, before the server answers, and moves focus to the next row', async () => {
    const h = mountStorage();
    await itemNames();
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await moveToTrash(h, 'research/metrics.md');
    await answer.reached;

    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/competitors.mdx')),
    );

    const reread = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');
  });

  test('a move to the trash with motion on takes its row out while its menu is still closing and moves focus to the next row', async () => {
    const h = mountStorage();
    await itemNames();
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    expect(matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(true);
    const next = await actionsFor('research/competitors.mdx');
    const closing = await openMenu(h, 'research/metrics.md');
    closing.setAttribute('data-test-held-menu-exit', '');
    const heldExit = document.createElement('style');
    heldExit.textContent =
      '[data-test-held-menu-exit][data-closed] { animation-play-state: paused !important; }';
    document.head.append(heldExit);
    onTestFinished(() => heldExit.remove());
    const arrival = new Promise<{ readonly fromMenu: boolean; readonly menuExiting: boolean }>(
      (resolve) => {
        next.addEventListener(
          'focusin',
          ({ relatedTarget }) =>
            resolve({
              fromMenu: relatedTarget instanceof Node && closing.contains(relatedTarget),
              menuExiting:
                closing.hasAttribute('data-closed') && closing.getAnimations().length > 0,
            }),
          { once: true },
        );
      },
    );

    await h.user.click(within(closing).getByRole('menuitem', { name: 'Move to Trash' }));
    await answer.reached;

    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(() => expect(document.activeElement).toBe(next));
    expect(await arrival).toEqual({ fromMenu: true, menuExiting: true });

    answer.release();

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
  });

  test('a move to the trash the server refuses brings its row back before the list is read again, says why, and puts focus back on it', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 403 });
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await moveToTrash(h, 'research/metrics.md');
    await answer.reached;
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/competitors.mdx')),
    );
    const reread = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    answer.release();

    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "You can't delete files in this brain.", description: null },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
    await vi.waitFor(async () =>
      expect(document.activeElement).toBe(await actionsFor('research/metrics.md')),
    );
  });

  test('a move to the trash of a file already gone from the brain keeps its row out while the list is read again and says so', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 404, data: { resource: 'document' } });
    const reread = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await moveToTrash(h, 'research/metrics.md');
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: 'research/metrics.md is no longer in this brain.',
          description: null,
        },
      ]),
    );
    await vi.waitFor(() => expect(h.queries.isMutating()).toBe(0));
    expect(await itemNames()).not.toContain('research/metrics.md');
  });

  test('a move to the trash whose outcome is unknown keeps its row out, says so, and lets the next read decide', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { answer: 'none', applied: false });
    h.fake.failNext('brains.space.documents.list', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    const reread = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });
    await moveToTrash(h, 'research/metrics.md');
    await check.reached;
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
    check.release();
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title:
            "It isn't clear whether research/metrics.md was moved to the trash. Reload the page to check.",
          description: null,
        },
      ]),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');

    reread.release();

    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
  });

  test('a file moved to the trash that the server lists again shows once Storage opens again', async () => {
    const h = mountStorage();
    await itemNames();
    const space = h.fake.space.get(RESEARCH.brainId) ?? expect.unreachable('the brain has a space');
    const at = space.documents.findIndex((item) => item.path === 'research/metrics.md');
    const metrics = space.documents[at] ?? expect.unreachable('metrics is listed');
    await moveToTrash(h, 'research/metrics.md');
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    await vi.waitFor(() =>
      expect(h.queries.isFetching({ queryKey: brainSpaceKey(SCOPE) })).toBe(0),
    );
    expect(await itemNames()).not.toContain('research/metrics.md');

    h.switchBrain(null);
    await vi.waitFor(() =>
      expect(screen.queryByRole('table', { name: 'Largest documents' })).toBeNull(),
    );
    space.documents.splice(at, 0, metrics);
    h.switchBrain(BRAIN_PATH);

    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
  });

  test('a move to the trash that landed before its answer was lost counts as moved', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    await moveToTrash(h, 'research/metrics.md');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'research/metrics.md moved to the trash', description: null },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/metrics.md'));
  });

  test('a lost move to the trash that did not land is not mistaken for an earlier trash entry at the same path', async () => {
    const deletedAt = Date.parse('2026-11-12T12:00:00.000Z');
    const expiresAt = deletedAt + 7 * 24 * 60 * 60 * 1000;
    const h = mountStorage({
      trash: {
        entries: [
          {
            id: 'trash-earlier-metrics',
            kind: 'document',
            path: 'research/metrics.md',
            deletedAt: new Date(deletedAt).toISOString(),
            createdAt: new Date(deletedAt).toISOString(),
            expiresAt: new Date(expiresAt).toISOString(),
            bytes: 5 * MB,
            fileCount: 1,
          },
        ],
      },
    });
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: false });
    await moveToTrash(h, 'research/metrics.md');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't move research/metrics.md to the trash. Try again.",
          description: null,
        },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).toContain('research/metrics.md'));
  });

  test('a lost move to the trash is left unconfirmed when newer deletions push it past the first trash page', async () => {
    const deletedAt = Date.parse('2099-01-01T00:00:00.000Z');
    const h = mountStorage({
      trash: {
        entries: Array.from({ length: PAGE_LIMIT_MAX }, (_, index) => ({
          id: `trash-newer-${index}`,
          kind: 'document' as const,
          path: `research/newer/${index}.md`,
          deletedAt: new Date(deletedAt + index).toISOString(),
          createdAt: new Date(deletedAt + index).toISOString(),
          expiresAt: new Date(deletedAt + index + 7 * 24 * 60 * 60 * 1000).toISOString(),
          bytes: MB,
          fileCount: 1,
        })),
      },
    });
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    await moveToTrash(h, 'research/metrics.md');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title:
            "It isn't clear whether research/metrics.md was moved to the trash. Reload the page to check.",
          description: null,
        },
      ]),
    );
  });

  test('Permanently delete confirms, then deletes the path for good in one call and refreshes the space and the list', async () => {
    const path = 'research/meeting\tminutes.md';
    const displayed = 'research/meeting\\u0009minutes.md';
    const target = item(path, MB);
    const documentId = target.id;
    const h = mountStorage({
      space: { ...SPACE, documents: [target, item('remaining.md', MB)] },
    });
    await itemNames();
    const before = h.fake.requests.length;
    await h.user.click(
      within(await openMenu(h, displayed)).getByRole('menuitem', { name: 'Permanently delete' }),
    );
    const dialog = await screen.findByRole('alertdialog', {
      name: `Permanently delete ${displayed}?`,
    });
    expect(sent(h.fake, 'brains.documents.delete')).toEqual([]);

    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: `${displayed} permanently deleted`, description: null },
      ]),
    );
    await vi.waitFor(async () => expect(await itemNames()).not.toContain(displayed));
    const after = operationsAfter(h.fake, before);
    expect(after.filter((operation) => operation === 'brains.documents.delete')).toHaveLength(1);
    expect(after[0]).toBe('brains.documents.delete');
    expect(after).not.toContain('brains.trash.delete');
    expect(after).toEqual(
      expect.arrayContaining(['brains.space.get', 'brains.space.documents.list']),
    );
    const deleted = h.fake.requests.find(
      (request) => request.operation === 'brains.documents.delete',
    );
    expect(deleted?.params).toEqual({ brainId: RESEARCH.brainId, documentId, permanent: 'true' });
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries ?? []).toEqual([]);
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  test('a permanent delete keeps its row until the server answers', async () => {
    const h = mountStorage();
    await itemNames();
    const answer = h.fake.hold('brains.documents.delete', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');
    await answer.reached;

    expect(await within(dialog).findByRole('button', { name: 'Deleting' })).toBeTruthy();
    expect(
      document.querySelector('button[aria-label="Actions for research/roadmap.md"]'),
    ).not.toBeNull();

    answer.release();

    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/roadmap.md'));
  });

  test('a permanently deleted path leaves the list as soon as the delete is confirmed, while the list is still being read again', async () => {
    const h = mountStorage();
    await itemNames();
    const reread = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await confirmPermanentDelete(h, 'research/roadmap.md');
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await itemNames()).not.toContain('research/roadmap.md');
  });

  test('a failed permanent delete keeps the dialog open with the reason', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500 });
    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');

    const failure = await within(dialog).findByRole('alert');
    expect(failure).toBeVisible();
    expect(failure.textContent).toBe("Couldn't permanently delete research/roadmap.md. Try again.");
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await itemNames()).toContain('research/roadmap.md');
  });

  test('a permanent delete that landed before its answer was lost counts as done', async () => {
    const h = mountStorage();
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    await confirmPermanentDelete(h, 'research/roadmap.md');

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/roadmap.md'));
  });

  test('a lost permanent delete is left unconfirmed when the list it would leave is cut off', async () => {
    const h = mountStorage({
      space: {
        ...SPACE,
        documents: [...FILES, ...filler(BRAIN_SPACE_ITEMS_LIMIT + 2 - FILES.length)],
      },
    });
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');

    const failure = await within(dialog).findByRole('alert');
    expect(failure).toBeVisible();
    expect(failure.textContent).toBe(
      "It isn't clear whether research/roadmap.md was deleted. Reload the page to check.",
    );
  });

  test('a lost permanent delete counts as done when the list it would leave fills its page but ends there', async () => {
    const h = mountStorage({
      space: {
        ...SPACE,
        documents: [...FILES, ...filler(BRAIN_SPACE_ITEMS_LIMIT + 1 - FILES.length)],
      },
    });
    await itemNames();
    h.fake.failNext('brains.documents.delete', { status: 500, applied: true });
    await confirmPermanentDelete(h, 'research/roadmap.md');

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(async () => expect(await itemNames()).not.toContain('research/roadmap.md'));
  });

  function trashEntry(
    kind: 'document' | 'folder',
    path: string,
    deletedAt: number,
  ): SettingsApiTrashEntry {
    return {
      id: `trash-${path.replaceAll('/', '-')}`,
      kind,
      path,
      deletedAt: new Date(deletedAt).toISOString(),
      createdAt: new Date(deletedAt).toISOString(),
      expiresAt: new Date(deletedAt + 7 * 24 * 60 * 60 * 1000).toISOString(),
      bytes: MB,
      fileCount: 1,
    };
  }

  async function permanentDeleteLostWhile(
    elsewhere: (moves: {
      readonly takeOutOfList: () => void;
      readonly putBackInList: () => void;
      readonly trash: (entries: SettingsApiTrashEntry[]) => void;
    }) => { readonly beforeTrashRead: () => void; readonly beforeTrashAnswer?: () => void },
  ) {
    const h = mountStorage();
    await itemNames();
    const space = h.fake.space.get(RESEARCH.brainId) ?? expect.unreachable('the brain has a space');
    const roadmap =
      space.documents.find((item) => item.path === 'research/roadmap.md') ??
      expect.unreachable('roadmap is listed');
    const steps = elsewhere({
      takeOutOfList: () => {
        space.documents.splice(space.documents.indexOf(roadmap), 1);
      },
      putBackInList: () => {
        space.documents.push(roadmap);
      },
      trash: (entries) => {
        h.fake.trash.set(RESEARCH.brainId, {
          entries,
          retentionDays: 7,
          restoredPaths: {},
          entriesEmptyLeaves: 0,
        });
      },
    });
    h.fake.failNext('brains.documents.delete', { status: 500, applied: false });
    const check = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    const trashRead = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      trashRead.release();
    });
    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');
    await check.reached;
    steps.beforeTrashRead();
    check.release();
    await trashRead.reached;
    steps.beforeTrashAnswer?.();
    trashRead.release();
    return within(dialog).findByRole('alert');
  }

  const UNCLEAR =
    "It isn't clear whether research/roadmap.md was deleted. Reload the page to check.";

  test('a lost permanent delete is left unconfirmed when the item went to the trash instead', async () => {
    const failure = await permanentDeleteLostWhile(({ takeOutOfList, trash }) => ({
      beforeTrashRead: () => {
        takeOutOfList();
        trash([trashEntry('document', 'research/roadmap.md', Date.now())]);
      },
    }));
    expect(failure.textContent).toBe(UNCLEAR);
  });

  test('a lost permanent delete is left unconfirmed when the folder holding the item went to the trash instead', async () => {
    const failure = await permanentDeleteLostWhile(({ takeOutOfList, trash }) => ({
      beforeTrashRead: () => {
        takeOutOfList();
        trash([trashEntry('folder', 'research', Date.now())]);
      },
    }));
    expect(failure.textContent).toBe(UNCLEAR);
  });

  test('a lost permanent delete is left unconfirmed when the trash continues past the page it was checked against', async () => {
    const failure = await permanentDeleteLostWhile(({ takeOutOfList, trash }) => ({
      beforeTrashRead: () => {
        takeOutOfList();
        const now = Date.now();
        trash([
          trashEntry('document', 'research/roadmap.md', now - PAGE_LIMIT_MAX - 1),
          ...Array.from({ length: PAGE_LIMIT_MAX }, (_, index) =>
            trashEntry('document', `notes/newer-${index}.md`, now - index),
          ),
        ]);
      },
    }));
    expect(failure.textContent).toBe(UNCLEAR);
  });

  test('a lost permanent delete is not confirmed when the item is restored while it is checked', async () => {
    const failure = await permanentDeleteLostWhile(({ takeOutOfList, putBackInList, trash }) => ({
      beforeTrashRead: () => {
        takeOutOfList();
        trash([]);
      },
      beforeTrashAnswer: putBackInList,
    }));
    expect(failure).toBeVisible();
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't permanently delete research/roadmap.md. Try again.",
          description: null,
        },
      ]),
    );
  });

  test('a lost permanent delete of a file renamed elsewhere before the check is not taken as done', async () => {
    const h = mountStorage();
    await itemNames();
    const space = h.fake.space.get(RESEARCH.brainId) ?? expect.unreachable('the brain has a space');
    const at = space.documents.findIndex((item) => item.path === 'research/roadmap.md');
    const roadmap = space.documents[at] ?? expect.unreachable('roadmap is listed');
    h.fake.failNext('brains.documents.delete', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.space.documents.list', { phase: 'request' });
    onTestFinished(() => check.release());

    const dialog = await confirmPermanentDelete(h, 'research/roadmap.md');
    await check.reached;
    space.documents[at] = { ...roadmap, path: 'research/plans/roadmap.md' };
    check.release();

    expect(await within(dialog).findByRole('alert')).toBeVisible();
    expect(shownToasts().map((toast) => toast.title)).not.toContain(
      'research/roadmap.md permanently deleted',
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(async () => expect(await itemNames()).toContain('research/plans/roadmap.md'));
  });

  test('Permanently delete of an asset takes only its row out, with nothing put in the trash', async () => {
    const h = mountStorage();
    await itemNames();
    const diagram =
      h.fake.space
        .get(RESEARCH.brainId)
        ?.assets.find((item) => item.path === 'assets/diagram.png') ??
      expect.unreachable('the diagram is listed');
    await h.user.click(screen.getByRole('button', { name: 'Assets' }));
    expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4', 'assets/diagram.png']);
    await h.user.click(
      within(await openMenu(h, 'assets/diagram.png')).getByRole('menuitem', {
        name: 'Permanently delete',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Permanently delete assets/diagram.png?',
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));

    await vi.waitFor(async () =>
      expect(await itemNames('Largest assets')).toEqual(['assets/demo.mp4']),
    );
    expect(sent(h.fake, 'brains.assets.delete').map((request) => request.params)).toEqual([
      { brainId: RESEARCH.brainId, assetId: diagram.id, permanent: 'true' },
    ]);
    expect(sent(h.fake, 'brains.documents.delete')).toEqual([]);
    expect(h.fake.trash.get(RESEARCH.brainId)?.entries ?? []).toEqual([]);
  });

  test('a reader who cannot edit can open items but not delete them', async () => {
    const h = mountStorage({ brain: { ...RESEARCH, role: 'viewer' } });
    await itemNames();
    const menu = await openMenu(h, 'research/interviews/log.md');
    expect(within(menu).getByRole('menuitem', { name: 'Open' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'Move to Trash' })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: 'Permanently delete' })).toBeNull();
  });
});
