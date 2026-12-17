import type {
  CloudFolderActivityRow,
  CloudFolderState,
  CloudFolderStuckDoc,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BRAIN_URL,
  FOLDER,
  renderFolderSync,
  showCloudBrain,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';

const SHORT_NAME = 'a.md';
const LONG_NAME = 'research/2026/field-notes-from-the-northern-survey-expedition-final.pdf';
const MIN_VISIBLE_NAME_PX = 64;
const MIN_VISIBLE_SIDE_TEXT_PX = 40;
const DETAILS_NAME = `Copy details for ${SHORT_NAME}`;
const ERROR_DETAIL = 'The cloud refused this file because it is larger than the upload limit';

function folderState(
  activity: readonly CloudFolderActivityRow[],
  stuck: readonly CloudFolderStuckDoc[],
): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: FOLDER,
    phase: stuck.length === 0 ? 'up-to-date' : 'needs-attention',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity,
    lastError: null,
    lastSyncedAt: null,
    updatedAt: Date.now(),
  };
}

function errorNotice(id: string, path: string): CloudFolderActivityRow {
  return {
    id,
    path,
    kind: 'error',
    at: Date.now(),
    detail: ERROR_DETAIL,
    reason: null,
    unseen: false,
  };
}

function stuckDoc(): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-7',
    documentPath: SHORT_NAME,
    relPath: SHORT_NAME,
    reason: 'internal',
    owner: 'user',
    shape: null,
    detail: 'the host stopped answering',
    attempts: 3,
    since: Date.now() - 60_000,
    nextRetryAt: null,
  };
}

function installDesktop(
  activity: readonly CloudFolderActivityRow[],
  stuck: readonly CloudFolderStuckDoc[] = [],
  cloud: Partial<OkDesktopBridge['cloud']> = {},
): void {
  const ok = async () => ({ ok: true as const });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: {},
      cloud: {
        bindFolder: async () => ({ ok: true, folder: FOLDER }),
        unbindFolder: async () => ({ ok: true }),
        openFolder: ok,
        getFolderState: async () => folderState(activity, stuck),
        onFolderState: () => () => {},
        retryFolderDoc: ok,
        repairFolderDoc: ok,
        resolveFolderDoc: ok,
        folderConflictContent: async () => null,
        repairFolder: ok,
        retryFolder: async () => {},
        markFolderSeen: async () => {},
        changeFolder: async () => ({ ok: true, folder: FOLDER }),
        removeAsset: ok,
        revealAsset: ok,
        assetStatusSeed: async () => [],
        localRender: async () => null,
        onLocalFilesChanged: () => () => {},
        onAssetStatus: () => () => {},
        ...cloud,
      },
    },
  });
  showCloudBrain();
}

interface NameRendering {
  readonly text: string;
  readonly visibleWidth: number;
  readonly clipped: boolean;
  readonly ellipsis: string;
}

function nameRendering(row: HTMLElement, name: string): NameRendering {
  const span = within(row).getByTitle(name);
  return {
    text: span.textContent ?? '',
    visibleWidth: Math.round(span.getBoundingClientRect().width),
    clipped: span.scrollWidth > span.clientWidth,
    ellipsis: getComputedStyle(span).textOverflow,
  };
}

function visibleWidthOfText(row: HTMLElement, text: string): number {
  return Math.round(within(row).getByText(text).getBoundingClientRect().width);
}

function rowFor(list: HTMLElement, name: string): HTMLElement {
  const row = within(list)
    .getAllByRole('listitem')
    .find((item) => within(item).queryByTitle(name) !== null);
  if (row === undefined) throw new Error(`no row carries the name ${name}`);
  return row;
}

function expectRowInsideList(row: HTMLElement, list: HTMLElement): void {
  const rowBox = row.getBoundingClientRect();
  const listBox = list.getBoundingClientRect();
  expect(rowBox.left).toBeGreaterThanOrEqual(listBox.left);
  expect(rowBox.right).toBeLessThanOrEqual(listBox.right);
  expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
}

async function openPage(): Promise<void> {
  renderFolderSync({ badge: false });
  await screen.findByTestId('folder-sync-path');
}

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function statusTexts(): (string | null)[] {
  return screen.getAllByRole('status').map((status) => status.textContent);
}

afterEach(() => {
  vi.restoreAllMocks();
  uninstallDesktop();
});

describe('Folder sync settings attachment conflict explanations', () => {
  test.each([
    [
      'asset-rename-lost-to-rename',
      'media/theirs.png',
      'Used the cloud name media/theirs.png instead of your local name media/mine.png',
    ],
    [
      'asset-delete-lost-to-change',
      null,
      'Brought back media/mine.png because it changed in the cloud',
    ],
    [
      'asset-delete-lost-to-change',
      'media/deleted.png',
      'Brought back media/deleted.png as media/mine.png because it was renamed in the cloud',
    ],
    [
      'asset-cloud-delete-reversed',
      null,
      'Uploaded your local file media/mine.png because its cloud copy was deleted',
    ],
  ] as const)('explains %s with detail %s in the notices', async (reason, detail, copy) => {
    installDesktop([
      {
        id: 'attachment-conflict',
        path: 'media/mine.png',
        kind: 'info',
        reason,
        detail,
        at: Date.now(),
        unseen: true,
      },
    ]);
    await openPage();
    const activity = await screen.findByTestId('cloud-folder-notices');
    expect(within(activity).getByText(copy)).toBeVisible();
  });
});

describe('Folder sync settings file names on screen', () => {
  test('every error notice shows its file name beside the word Error, its detail and time', async () => {
    installDesktop([errorNotice('short', SHORT_NAME), errorNotice('long', LONG_NAME)]);
    await openPage();
    const list = await screen.findByTestId('cloud-folder-notices');

    const shortRow = rowFor(list, SHORT_NAME);
    expect(nameRendering(shortRow, SHORT_NAME)).toMatchObject({
      text: SHORT_NAME,
      clipped: false,
    });
    expect(nameRendering(shortRow, SHORT_NAME).visibleWidth).toBeGreaterThan(0);

    const longRow = rowFor(list, LONG_NAME);
    const long = nameRendering(longRow, LONG_NAME);
    expect(long).toMatchObject({ text: LONG_NAME, clipped: true, ellipsis: 'ellipsis' });
    expect(long.visibleWidth).toBeGreaterThanOrEqual(MIN_VISIBLE_NAME_PX);
    expect(visibleWidthOfText(longRow, ERROR_DETAIL)).toBeGreaterThanOrEqual(
      MIN_VISIBLE_SIDE_TEXT_PX,
    );

    expectRowInsideList(shortRow, list);
    expectRowInsideList(longRow, list);
  });
});

describe("Folder sync settings copying a stuck file's details", () => {
  test('the details button names its file, copies the incident and says "Copied" at the button', async () => {
    const write = clipboardAccepts();
    installDesktop([], [stuckDoc()]);
    await openPage();

    const button = await screen.findByRole('button', { name: DETAILS_NAME });
    expect(within(button).getByText('Copy details', { exact: true })).toBeVisible();

    await userEvent.click(button);

    await vi.waitFor(() => expect(statusTexts()).toContain('Copied'));
    expect(screen.getByRole('button', { name: DETAILS_NAME })).toBe(button);
    const copied = String(write.mock.calls[0]?.[0]);
    expect(copied).toContain('incident: incident-7');
    expect(copied).toContain('reason: internal');
    expect(copied).toContain('detail: the host stopped answering');
    expect(copied).toContain('attempts: 3');
    expect(copied).not.toContain('message:');
  });

  test('the copied details carry the raw host message of the last failed command', async () => {
    const write = clipboardAccepts();
    installDesktop([], [stuckDoc()], {
      getFolderState: async () => ({
        ...folderState([], [stuckDoc()]),
        automaticRecovery: 'unsupported-provider',
      }),
      repairFolderDoc: async () => ({ ok: false, reason: 'busy', message: 'lock held by pid 4' }),
    });
    await openPage();

    await userEvent.click(await screen.findByTestId('cloud-folder-stuck-repair'));
    expect((await screen.findByTestId('cloud-folder-command-error')).textContent).toBe(
      'Folder sync is busy. Try again in a moment.',
    );
    await userEvent.click(screen.getByRole('button', { name: DETAILS_NAME }));

    await vi.waitFor(() => expect(statusTexts()).toContain('Copied'));
    expect(String(write.mock.calls[0]?.[0])).toContain('message: lock held by pid 4');
  });

  test('a refused details copy says "Couldn\'t copy" on the button', async () => {
    clipboardRefuses();
    installDesktop([], [stuckDoc()]);
    await openPage();
    const button = await screen.findByRole('button', { name: DETAILS_NAME });

    await userEvent.click(button);

    await vi.waitFor(() => expect(statusTexts()).toContain("Couldn't copy"));
    expect(within(button).getByText("Couldn't copy")).toBeVisible();
  });
});

function typeSetting(element: HTMLElement): { fontFamily: string; textTransform: string } {
  const style = getComputedStyle(element);
  return { fontFamily: style.fontFamily, textTransform: style.textTransform };
}

async function stuckFileActions(): Promise<HTMLElement[]> {
  return [
    await screen.findByTestId('cloud-folder-stuck-open-folder'),
    screen.getByRole('button', { name: DETAILS_NAME }),
    screen.getByTestId('cloud-folder-stuck-report'),
  ];
}

describe('Folder sync settings stuck file actions beside a primary', () => {
  test('beside Repair this file, the other actions take its monospace capitals', async () => {
    installDesktop([], [stuckDoc()], {
      getFolderState: async () => ({
        ...folderState([], [stuckDoc()]),
        automaticRecovery: 'unsupported-provider',
      }),
    });
    await openPage();

    const actions = await stuckFileActions();
    const repair = typeSetting(screen.getByTestId('cloud-folder-stuck-repair'));
    expect(repair.textTransform).toBe('uppercase');
    for (const action of actions) expect(typeSetting(action)).toEqual(repair);
  });

  test('when repair is automatic and no primary is offered, the same actions keep regular type', async () => {
    installDesktop([], [stuckDoc()], {
      getFolderState: async () => ({
        ...folderState([], [stuckDoc()]),
        automaticRecovery: 'supported',
      }),
    });
    await openPage();

    const actions = await stuckFileActions();
    expect(screen.queryByTestId('cloud-folder-stuck-repair')).toBeNull();
    for (const action of actions) expect(typeSetting(action).textTransform).toBe('none');
  });
});
