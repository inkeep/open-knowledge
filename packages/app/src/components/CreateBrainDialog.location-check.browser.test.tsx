import {
  type BrainIdentity,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  CreateBrainDialog,
  CreateBrainError,
  type InsideBrain,
  type NewLocalBrainInput,
} from './CreateBrainDialog';

const PARENT = '/Users/ada/Projects';
const TEAM_BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (TEAM_BRAIN_ID === undefined) throw new Error('the fixture id is a brain id');
const TEAM_BRAIN: BrainIdentity = { host: 'device', brainId: TEAM_BRAIN_ID };
const INSIDE_TEAM: BrainCreateCheckAnswer = {
  kind: 'nested-project',
  brain: TEAM_BRAIN,
  folder: `${PARENT}/team-wiki`,
};

type Check = (request: BrainCreateCheckRequest) => Promise<BrainCreateCheckAnswer>;

interface Dialog {
  readonly checks: BrainCreateCheckRequest[];
  readonly creates: NewLocalBrainInput[];
  readonly opened: InsideBrain[];
  answerWith(next: Check): void;
  createWith(next: () => Promise<void>): void;
}

function dialogBridge(): OkDesktopBridge {
  return {
    fs: { defaultProjectsRoot: () => Promise.resolve(PARENT) },
    dialog: { openFolder: () => Promise.resolve(null) },
    integrations: {
      status: () =>
        Promise.resolve({
          available: true,
          editors: [],
          path: { shellDetected: false, rcFilesToTouch: [], state: 'not-installed' },
          skills: [],
          detectedEditorIds: [],
        }),
    },
    project: { recordCreateNewBannerShown: () => Promise.resolve() },
  } as unknown as OkDesktopBridge;
}

async function renderDialog(
  options: {
    readonly shownBrain?: BrainIdentity;
    readonly check?: Check;
    readonly pauseNoticeTimers?: boolean;
  } = {},
): Promise<Dialog> {
  let check: Check = options.check ?? (() => Promise.resolve({ kind: 'free' }));
  let create = () => Promise.resolve();
  const dialog: Dialog = {
    checks: [],
    creates: [],
    opened: [],
    answerWith: (next) => {
      check = next;
    },
    createWith: (next) => {
      create = next;
    },
  };
  if (options.pauseNoticeTimers) {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    onTestFinished(() => {
      visibility.mockRestore();
    });
  }
  renderWithI18n(
    <>
      <CreateBrainDialog
        open
        onOpenChange={() => {}}
        bridge={dialogBridge()}
        checkCreate={(request) => {
          dialog.checks.push(request);
          return check(request);
        }}
        createBrain={(input) => {
          dialog.creates.push(input);
          return create();
        }}
        shownBrain={options.shownBrain ?? null}
        brainName={(brain) => (brain.host === 'device' ? 'Team Wiki' : null)}
        openBrain={(inside) => dialog.opened.push(inside)}
      />
      <BaseToaster />
    </>,
  );
  await waitFor(() =>
    expect(screen.getByTestId('create-location-display').textContent).toContain(PARENT),
  );
  return dialog;
}

function typeName(value: string) {
  fireEvent.change(screen.getByTestId('create-name'), { target: { value } });
}

function createButton(): HTMLButtonElement {
  const button = screen.getByTestId('create-submit');
  if (!(button instanceof HTMLButtonElement)) throw new Error('Create is not a button');
  return button;
}

async function expectCreateAvailable(available: boolean) {
  await waitFor(() => expect(createButton().disabled).toBe(!available));
}

const OUTSIDE_IT = "This location is inside Team Wiki. A brain can't be made inside another brain.";
const IN_THIS_WINDOW =
  'This location is inside Team Wiki, the brain this window shows. Choose a location outside it.';

function bannerText(): string {
  return (screen.getByTestId('create-banner-nested').querySelector('p')?.textContent ?? '').replace(
    /\s+/g,
    ' ',
  );
}

function toastTexts(): string[] {
  return shownNotices().map(({ title }) => title ?? '');
}

afterEach(() => {
  cleanup();
  toast.clearAll();
});

describe('the location check New brain asks before Create', () => {
  test('asks with the parent and the cleaned name that Create is then sent', async () => {
    const dialog = await renderDialog();
    typeName('.hidden-notes');
    await expectCreateAvailable(true);
    fireEvent.click(createButton());
    await waitFor(() => expect(dialog.creates).toHaveLength(1));

    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'hidden-notes' });
    expect(dialog.creates[0]).toMatchObject({
      parent: PARENT,
      name: 'hidden-notes',
      initialName: '.hidden-notes',
    });
  });

  test('a name longer than 120 characters shows the field error and holds Create', async () => {
    await renderDialog();
    typeName('a'.repeat(120));
    await expectCreateAvailable(true);
    typeName('a'.repeat(121));
    expect(screen.getByRole('alert').textContent).toBe('Keep the name to 120 characters or fewer.');
    expect(screen.getByRole('textbox', { name: 'Brain name' }).getAttribute('aria-invalid')).toBe(
      'true',
    );
    await expectCreateAvailable(false);
  });

  test('inside a brain the window does not show, Create is unavailable and the banner offers to open that brain', async () => {
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    await userEvent.click(screen.getByRole('button', { name: 'Open Team Wiki' }));
    expect(dialog.opened).toEqual([
      { kind: 'nested-project', brain: INSIDE_TEAM.brain, folder: `${PARENT}/team-wiki` },
    ]);
  });

  test('inside the brain the window shows, the banner says so and offers no button', async () => {
    await renderDialog({ shownBrain: TEAM_BRAIN, check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');

    await waitFor(() => expect(bannerText()).toBe(IN_THIS_WINDOW));
    await expectCreateAvailable(false);
    expect(screen.queryByRole('button', { name: /^Open / })).toBeNull();
  });

  test("a Cloud brain's synced folder is named by its folder when no name is at hand", async () => {
    const server = parseCloudServer('https://cloud.example');
    const brainId = parseCloudBrainId('0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10');
    if (server === undefined || brainId === undefined) throw new Error('a fixture was refused');
    await renderDialog({
      check: () =>
        Promise.resolve({
          kind: 'nested-project',
          brain: { host: 'cloud', server, brainId },
          folder: '/Users/ada/Documents/Atlas',
        }),
    });
    typeName('Drafts');

    expect(await screen.findByRole('button', { name: 'Open Atlas' })).toBeTruthy();
    await expectCreateAvailable(false);
  });

  test('the banner is in a status region that was there before it appeared', async () => {
    await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    const region = screen.getByTestId('create-target-caption').closest('[role="status"]');
    expect(region).not.toBeNull();
    typeName('Drafts');

    const banner = await screen.findByTestId('create-banner-nested');
    expect(region?.contains(banner)).toBe(true);
  });

  test('a changed caption is announced alone, while a banner that changes in place is announced whole', async () => {
    const server = parseCloudServer('https://cloud.example');
    const brainId = parseCloudBrainId('0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10');
    if (server === undefined || brainId === undefined) throw new Error('a fixture was refused');
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');
    const banner = await screen.findByTestId('create-banner-nested');
    const caption = screen.getByTestId('create-target-caption');
    expect(caption.closest('[aria-atomic]')?.getAttribute('aria-atomic')).toBe('false');

    dialog.answerWith(() =>
      Promise.resolve({
        kind: 'nested-project',
        brain: { host: 'cloud', server, brainId },
        folder: `${PARENT}/Atlas`,
      }),
    );
    typeName('Drafts two');
    await waitFor(() => expect(banner.textContent).toContain('This location is inside Atlas.'));
    expect(screen.getByTestId('create-banner-nested')).toBe(banner);

    for (const changed of within(banner).getAllByText('Atlas')) {
      const announced = changed.closest('[aria-atomic]');
      expect(announced?.getAttribute('aria-atomic')).toBe('true');
      expect(announced?.textContent).toContain(
        "This location is inside Atlas. A brain can't be made inside another brain.",
      );
      expect(announced?.textContent).toContain('Open Atlas');
    }
  });

  test('changing the name asks again, and a banner the new answer clears does not stay', async () => {
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');
    await screen.findByTestId('create-banner-nested');

    dialog.answerWith(() => Promise.resolve({ kind: 'free' }));
    typeName('Drafts two');
    await waitFor(() => expect(screen.queryByTestId('create-banner-nested')).toBeNull());
    await expectCreateAvailable(true);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts two' });
  });

  test('the window coming back into focus asks again', async () => {
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');
    await screen.findByTestId('create-banner-nested');

    dialog.answerWith(() => Promise.resolve({ kind: 'free' }));
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByTestId('create-banner-nested')).toBeNull());
    await expectCreateAvailable(true);
  });

  test('while Create is pending, the window coming back into focus asks nothing, and a failed Create asks again', async () => {
    const dialog = await renderDialog();
    typeName('Drafts');
    await expectCreateAvailable(true);
    const pending = Promise.withResolvers<void>();
    dialog.createWith(() => pending.promise);
    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    fireEvent.click(createButton());
    await waitFor(() => expect(dialog.creates).toHaveLength(1));
    const asked = dialog.checks.length;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent(window, new Event('focus'));
      act(() => {
        vi.runOnlyPendingTimers();
      });
    } finally {
      vi.useRealTimers();
    }
    expect(dialog.checks).toHaveLength(asked);
    expect(screen.queryByTestId('create-banner-nested')).toBeNull();

    pending.reject(new CreateBrainError({ kind: 'not-opened', message: null }));
    await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts' });
    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
  });

  test('a read that fails leaves Create available, and the next change of the name asks again', async () => {
    const dialog = await renderDialog({
      check: () => Promise.reject(new Error('the window lost its bridge')),
    });
    typeName('Drafts');
    await expectCreateAvailable(true);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts' });

    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    typeName('Drafts two');
    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts two' });
  });

  test('Create stays unavailable while an answer is awaited and becomes available once it is free', async () => {
    const dialog = await renderDialog();
    typeName('Drafts');
    await expectCreateAvailable(true);

    const awaited = Promise.withResolvers<BrainCreateCheckAnswer>();
    dialog.answerWith(() => awaited.promise);
    const asked = dialog.checks.length;
    typeName('Drafts two');
    expect(createButton().disabled).toBe(true);
    await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
    expect(createButton().disabled).toBe(true);

    awaited.resolve({ kind: 'free' });
    await expectCreateAvailable(true);
  });

  test('an answer for an older name never shows over the answer for a newer one', async () => {
    const older = Promise.withResolvers<BrainCreateCheckAnswer>();
    const check = vi.fn<Check>().mockReturnValueOnce(older.promise).mockResolvedValue(INSIDE_TEAM);
    const dialog = await renderDialog({ check });
    typeName('Old name');
    await waitFor(() => expect(dialog.checks).toHaveLength(1));

    typeName('New name');
    await screen.findByTestId('create-banner-nested');
    older.resolve({ kind: 'free' });
    await older.promise;

    await expectCreateAvailable(false);
    expect(screen.getByTestId('create-banner-nested')).toBeTruthy();
  });

  test('the banner stays the same element while keystrokes get the same answer', async () => {
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Plant');
    const banner = await screen.findByTestId('create-banner-nested');
    const asked = dialog.checks.length;

    typeName('Plant Care Notes');
    await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
    await expectCreateAvailable(false);

    expect(screen.getByTestId('create-banner-nested')).toBe(banner);
  });

  test('a location the folder question cannot read says so before Create, once, with no toast', async () => {
    await renderDialog({ check: () => Promise.resolve({ kind: 'discovery-failed' }) });
    typeName('Drafts');

    expect((await screen.findByTestId('create-location-unreadable')).textContent).toBe(
      'Could not finalize brain setup. Try again.',
    );
    await expectCreateAvailable(false);
    expect(toastTexts()).toEqual([]);
  });

  test('Create refused for another reason keeps its failure line and its toast', async () => {
    const dialog = await renderDialog();
    typeName('Drafts');
    await expectCreateAvailable(true);
    dialog.createWith(() =>
      Promise.reject(
        new CreateBrainError({ kind: 'refused', reason: 'mkdir-failed', message: 'EACCES' }),
      ),
    );

    fireEvent.click(createButton());

    const line = 'Could not create the brain folder. Pick a different folder.';
    await waitFor(() => expect(screen.getByTestId('create-submit-error').textContent).toBe(line));
    await waitFor(() => expect(toastTexts()).toEqual([line]));
  });

  test('Create refused because the location turned out to be inside a brain shows the banner, not a failure line', async () => {
    const dialog = await renderDialog();
    typeName('Drafts');
    await expectCreateAvailable(true);
    dialog.createWith(() =>
      Promise.reject(
        new CreateBrainError({
          kind: 'refused',
          reason: 'nested-project',
          message: 'Cannot create a brain inside an existing brain: /Users/ada/Projects/team-wiki',
        }),
      ),
    );
    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));

    fireEvent.click(createButton());

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    expect(screen.queryByTestId('create-submit-error')).toBeNull();
    expect(toastTexts()).toEqual([]);
  });

  const failedCheck: Check = () => Promise.reject(new Error('the window lost its bridge'));

  const freeCheck: Check = () => Promise.resolve({ kind: 'free' });

  test.each<{ firstCheck: string; check: Check; recheckOutcome: string; recheck: Check }>([
    {
      firstCheck: 'reported a free location',
      check: freeCheck,
      recheckOutcome: 'fails',
      recheck: failedCheck,
    },
    { firstCheck: 'failed', check: failedCheck, recheckOutcome: 'fails', recheck: failedCheck },
    {
      firstCheck: 'reported a free location',
      check: freeCheck,
      recheckOutcome: 'reports a free location',
      recheck: freeCheck,
    },
  ])(
    'Create refused inside a brain shows a failure line and toast when the first location check $firstCheck and the recheck $recheckOutcome',
    async ({ check, recheck }) => {
      const dialog = await renderDialog({ check });
      typeName('Drafts');
      await expectCreateAvailable(true);

      const pending = Promise.withResolvers<void>();
      dialog.createWith(() => pending.promise);
      const asked = dialog.checks.length;
      fireEvent.click(createButton());
      expect(createButton().textContent).toBe('Creating');
      dialog.answerWith(recheck);
      pending.reject(
        new CreateBrainError({
          kind: 'refused',
          reason: 'nested-project',
          message: 'Cannot create a brain inside an existing brain: /Users/ada/Projects/team-wiki',
        }),
      );

      await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
      await expectCreateAvailable(true);
      const line = 'A brain already exists at this location. Pick a different parent folder.';
      const form = within(screen.getByRole('dialog', { name: 'Create new brain' }));
      await waitFor(() => {
        expect(form.queryByRole('alert')?.textContent).toBe(line);
        expect(toastTexts()).toEqual([line]);
      });
    },
  );

  test('a focus recheck that finds an enclosing brain replaces the refusal line and toast with the banner', async () => {
    const dialog = await renderDialog({ pauseNoticeTimers: true });
    typeName('Drafts');
    await expectCreateAvailable(true);
    dialog.createWith(() =>
      Promise.reject(
        new CreateBrainError({
          kind: 'refused',
          reason: 'nested-project',
          message: 'Cannot create a brain inside an existing brain: /Users/ada/Projects/team-wiki',
        }),
      ),
    );
    dialog.answerWith(failedCheck);
    fireEvent.click(createButton());

    const line = 'A brain already exists at this location. Pick a different parent folder.';
    const form = within(screen.getByRole('dialog', { name: 'Create new brain' }));
    await waitFor(() => {
      expect(form.queryByRole('alert')?.textContent).toBe(line);
      expect(toastTexts()).toEqual([line]);
    });

    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    fireEvent(window, new Event('focus'));

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await waitFor(() =>
      expect({
        line: form.queryByRole('alert')?.textContent,
        toasts: toastTexts(),
      }).toEqual({ line: undefined, toasts: [] }),
    );
  });
});

describe('the banner for a location inside a brain, as a person reaches it', () => {
  withAppStylesheet();

  test('Open is the next stop after Browse when tabbing, and keeps a visible focus outline under forced colors', async () => {
    await emulateForcedColors('light');
    await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');
    const open = await screen.findByRole('button', { name: 'Open Team Wiki' });

    screen.getByTestId('create-browse').focus();
    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(open);
    expect(open.matches(':focus-visible')).toBe(true);
    const style = getComputedStyle(open);
    expect(style.outlineStyle).not.toBe('none');
    expect(Number.parseFloat(style.outlineWidth)).toBeGreaterThanOrEqual(1);
  });

  test('right to left, the banner mirrors and the path stays left to right', async () => {
    document.documentElement.dir = 'rtl';
    onTestFinished(() => document.documentElement.removeAttribute('dir'));
    await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    typeName('Drafts');
    const banner = await screen.findByTestId('create-banner-nested');

    const icon = banner.querySelector('svg');
    const message = banner.querySelector('p');
    if (icon === null || message === null) throw new Error('the banner has no icon or message');
    expect(icon.getBoundingClientRect().left).toBeGreaterThan(message.getBoundingClientRect().left);
    const path = screen.getByTestId('create-target-caption').querySelector('code');
    if (path === null) throw new Error('the caption shows no path');
    expect(getComputedStyle(path).direction).toBe('ltr');
    expect(getComputedStyle(banner).direction).toBe('rtl');
  });
});
