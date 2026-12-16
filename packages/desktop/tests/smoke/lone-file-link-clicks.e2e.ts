import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import {
  configureEphemeralGitRepositories,
  findEphemeralTestBrain,
} from '../support/git-fixture.test-helper';
import { seedExistingBrain } from './_helpers/app-product';
import { localBrainShownAt, openBrainOfFolder, showLocalBrain } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  loneFileSessionOf,
  loneFileWindowPaths,
  waitForLoneFileWindowAt,
} from './_helpers/lone-file-window';
import {
  chooseInPoppedMenu,
  nativeDialogsShown,
  openedFiles,
  poppedNativeMenus,
  recordNativeDialogsSeenByARefusal,
  recordNativeMenus,
  recordOpenedPaths,
} from './_helpers/os-handoff-recorders';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { seedFiles } from './_helpers/seed-files';
import { editorBody } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { recordToasts, toastsShown } from './_helpers/toasts';

const TARGET = resolveDesktopTarget();

const NOTE_HEADING = 'Trip notes';

const OPEN_IN_DEFAULT_APP = 'Open in default app';

interface NoteWindow {
  readonly app: ElectronApplication;
  readonly editor: Page;
  readonly address: string;
  readonly file: string;
}

type ClickOptions = Parameters<Locator['click']>[0];

function seedHome(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

async function launchApp(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  home: string,
  env: Readonly<Record<string, string>> = {},
): Promise<ElectronApplication> {
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: { TMPDIR: home, TMP: home, TEMP: home, OK_DESKTOP_E2E_SMOKE: '1', ...env },
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  return app;
}

async function openNote(app: ElectronApplication, home: string, file: string): Promise<NoteWindow> {
  await app.evaluate(({ app: electronApp }, path) => {
    electronApp.emit('open-file', { preventDefault() {} }, path);
  }, file);
  const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
  const session = await loneFileSessionOf(editor);
  await configureEphemeralGitRepositories(
    findEphemeralTestBrain(home, session.origin),
    session.origin,
  );
  await expect(editor.getByRole('heading', { name: NOTE_HEADING })).toBeVisible({
    timeout: 30_000,
  });
  await recordToasts(editor);
  return { app, editor, address: editor.url(), file: realpathSync.native(file) };
}

function linkInNote(note: NoteWindow, href: string): Locator {
  return editorBody(note.editor).getByRole('link', { name: `Link: ${href}`, exact: true });
}

function fileCardInNote(note: NoteWindow, name: string): Locator {
  return editorBody(note.editor).getByRole('link', { name, exact: true });
}

function wikiLinkInNote(note: NoteWindow, target: string): Locator {
  return editorBody(note.editor).getByRole('button', { name: `Wiki link: ${target}`, exact: true });
}

function focusedWindowId(app: ElectronApplication): Promise<number | null> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null);
}

async function windowIdOf(app: ElectronApplication, page: Page): Promise<number> {
  const native = await app.browserWindow(page);
  return native.evaluate((win: Electron.BrowserWindow) => win.id);
}

async function bringForward(app: ElectronApplication, page: Page): Promise<void> {
  const native = await app.browserWindow(page);
  const id = await native.evaluate((win: Electron.BrowserWindow) => {
    win.focus();
    return win.id;
  });
  await expect
    .poll(() => focusedWindowId(app), {
      timeout: 15_000,
      message: 'the window never took focus, so a later focus change would prove nothing',
    })
    .toBe(id);
}

async function readyToClick(note: NoteWindow): Promise<void> {
  await bringForward(note.app, note.editor);
  await note.editor.mouse.move(1, 1);
  const linkPopovers = note.editor
    .getByRole('dialog')
    .and(
      note.editor.locator('[data-ok-prop-panel="internal-link"], [data-ok-prop-panel="wiki-link"]'),
    );
  await expect(
    linkPopovers,
    'a link popover stayed open over the note, so the next click could land on it',
  ).toHaveCount(0, { timeout: 15_000 });
}

async function closeOpenedNote(note: NoteWindow, opened: Page): Promise<void> {
  const native = await note.app.browserWindow(opened);
  const closed = opened.waitForEvent('close', { timeout: 15_000 });
  await native.evaluate((win: Electron.BrowserWindow) => win.close());
  await closed;
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
}

async function expectNoteUnchanged(note: NoteWindow): Promise<void> {
  await expect(note.editor.getByRole('heading', { name: NOTE_HEADING })).toBeVisible();
  expect(note.editor.url(), 'the window that showed the link moved off its note').toBe(
    note.address,
  );
}

async function toastsSince(note: NoteWindow, mark: number): Promise<string[]> {
  return (await toastsShown(note.editor)).slice(mark);
}

async function clickToOpenNote(
  note: NoteWindow,
  link: Locator,
  target: { readonly file: string; readonly heading: string; readonly toast: string | null },
  click: ClickOptions = {},
): Promise<Page> {
  await readyToClick(note);
  const mark = (await toastsShown(note.editor)).length;
  await link.click({ ...click, timeout: 15_000 });
  if (target.toast !== null) {
    await expect
      .poll(() => toastsSince(note, mark), {
        timeout: 15_000,
        message: `the click showed no "${target.toast}" while its note opened`,
      })
      .toEqual([target.toast]);
  }
  const opened = await waitForLoneFileWindowAt(note.app, target.file, { timeout: 45_000 });
  expect(opened, 'the link opened its file in the window that showed the link').not.toBe(
    note.editor,
  );
  await expect(opened.getByRole('heading', { name: target.heading })).toBeVisible({
    timeout: 30_000,
  });
  expect(await loneFileWindowPaths(note.app)).toEqual(
    [note.file, realpathSync.native(target.file)].sort(),
  );
  await expectNoteUnchanged(note);
  if (target.toast === null) {
    expect(await toastsSince(note, mark), 'the click showed a toast while its note opened').toEqual(
      [],
    );
  }
  return opened;
}

async function clickToHandOff(
  note: NoteWindow,
  link: Locator,
  handedOver: readonly string[],
): Promise<void> {
  await readyToClick(note);
  await link.click({ timeout: 15_000 });
  await expect
    .poll(() => openedFiles(note.app), {
      timeout: 15_000,
      message: 'the link handed nothing, or more than its own file, to the OS',
    })
    .toEqual(handedOver);
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
  await expectNoteUnchanged(note);
}

async function clickToBeTold(
  note: NoteWindow,
  link: Locator,
  told: readonly string[],
): Promise<void> {
  await readyToClick(note);
  const mark = (await toastsShown(note.editor)).length;
  const windows = note.app.windows().length;
  await link.click({ timeout: 15_000 });
  await expect
    .poll(() => toastsSince(note, mark), {
      timeout: 15_000,
      message: `the click did not show exactly ${JSON.stringify(told)}`,
    })
    .toEqual(told);
  expect(note.app.windows(), 'a link that could not open opened a window').toHaveLength(windows);
  expect(await loneFileWindowPaths(note.app)).toEqual([note.file]);
  expect(await openedFiles(note.app), 'a link that could not open handed a file to the OS').toEqual(
    [],
  );
  await expectNoteUnchanged(note);
}

async function rightClickForMenu(note: NoteWindow, link: Locator): Promise<number> {
  await readyToClick(note);
  const before = (await poppedNativeMenus(note.app)).length;
  await link.click({ button: 'right', timeout: 15_000 });
  await expect
    .poll(async () => (await poppedNativeMenus(note.app)).length, {
      timeout: 15_000,
      message: 'the right-click popped no native menu, or more than one',
    })
    .toBe(before + 1);
  for (const labels of await poppedNativeMenus(note.app)) {
    expect(labels, `a popped menu offers no "${OPEN_IN_DEFAULT_APP}"`).toContain(
      OPEN_IN_DEFAULT_APP,
    );
  }
  return before;
}

function listingOf(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort();
}

async function waitForBrainWindowAt(
  app: ElectronApplication,
  brainId: DeviceBrainId,
  heading: string,
): Promise<Page> {
  let shown: Page | undefined;
  await expect(async () => {
    shown = undefined;
    for (const page of app.windows()) {
      if (localBrainShownAt(page.url()) !== brainId) continue;
      if (await editorBody(page).getByRole('heading', { name: heading, exact: true }).isVisible()) {
        shown = page;
        return;
      }
    }
    throw new Error(
      `no window shows the brain's page "${heading}"; the windows show ${JSON.stringify(app.windows().map((page) => page.url()))}`,
    );
  }).toPass({ timeout: 45_000 });
  if (shown === undefined) throw new Error(`no window shows the brain's page "${heading}"`);
  return shown;
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('links in a lone-file window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('opens each linked Markdown file in OpenKnowledge, in its own window or its brain', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedHome('ok-lone-file-md-links-');
    const loose = join(home, 'loose');
    const trips = join(loose, 'trips');
    const brain = join(home, 'project');
    seedFiles(loose, {
      'trips/trip-notes.md': [
        `# ${NOTE_HEADING}`,
        'See the [weather](weather.md).',
        'Plan [day one](days/day-one.md).',
        'Check the [budget](../budget.md).',
        'Compare with [last year](../archive/last-year.md).',
        'Follow the [route](route).',
        'Pack the [[gear]].',
        'Read [[days/day-one]] again.',
        'Tick off the [[Packing List]].',
        'Share the [[packing-list]].',
        'Fold it into the [plan](../../project/notes/plan.md).',
        '',
      ].join('\n\n'),
      'trips/weather.md': '# Weather\n\nRain by noon.\n',
      'trips/days/day-one.md': '# Day one\n\nThe coast road.\n',
      'trips/route.md': '# Route\n\nNorth along the ridge.\n',
      'trips/gear.md': '# Gear\n\nBoots and a stove.\n',
      'trips/Packing List.md': '# Packing List\n\nSocks and a rain jacket.\n',
      'budget.md': '# Budget\n\nFuel and food.\n',
      'archive/last-year.md': '# Last year\n\nThe lakes.\n',
    });
    seedFiles(brain, { 'notes/plan.md': '# Plan\n\nThe whole season.\n' });

    const app = await launchApp(captureStderrFor, home, pickedFoldersEnv(brain));
    const main = await waitForWindowByMode(app, 'main');
    const { brainId } = await openBrainOfFolder(main, brain);
    const note = await openNote(app, home, join(trips, 'trip-notes.md'));
    await recordOpenedPaths(app);

    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, 'weather.md'), {
        file: join(trips, 'weather.md'),
        heading: 'Weather',
        toast: 'Opening weather.md…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, 'days/day-one.md'), {
        file: join(trips, 'days', 'day-one.md'),
        heading: 'Day one',
        toast: 'Opening day-one.md…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, '../budget.md'), {
        file: join(loose, 'budget.md'),
        heading: 'Budget',
        toast: 'Opening budget.md…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, '../archive/last-year.md'), {
        file: join(loose, 'archive', 'last-year.md'),
        heading: 'Last year',
        toast: 'Opening last-year.md…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, 'route'), {
        file: join(trips, 'route.md'),
        heading: 'Route',
        toast: null,
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, wikiLinkInNote(note, 'gear'), {
        file: join(trips, 'gear.md'),
        heading: 'Gear',
        toast: 'Opening gear…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, wikiLinkInNote(note, 'days/day-one'), {
        file: join(trips, 'days', 'day-one.md'),
        heading: 'Day one',
        toast: 'Opening day-one…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, wikiLinkInNote(note, 'Packing List'), {
        file: join(trips, 'Packing List.md'),
        heading: 'Packing List',
        toast: 'Opening Packing List…',
      }),
    );
    await closeOpenedNote(
      note,
      await clickToOpenNote(note, wikiLinkInNote(note, 'packing-list'), {
        file: join(trips, 'Packing List.md'),
        heading: 'Packing List',
        toast: 'Opening packing-list…',
      }),
    );

    await readyToClick(note);
    const mark = (await toastsShown(note.editor)).length;
    await linkInNote(note, '../../project/notes/plan.md').click({ timeout: 15_000 });
    await expect
      .poll(() => toastsSince(note, mark), {
        timeout: 15_000,
        message: 'the click showed no "Opening plan.md…" while the brain opened',
      })
      .toEqual(['Opening plan.md…']);
    const brainWindow = await waitForBrainWindowAt(app, brainId, 'Plan');
    expect(brainWindow, 'the brain opened in the window that showed the link').not.toBe(
      note.editor,
    );
    expect(await loneFileWindowPaths(app)).toEqual([note.file]);
    await expectNoteUnchanged(note);

    expect(await openedFiles(app), 'a Markdown link was handed to the OS').toEqual([]);
    expect(await toastsShown(note.editor)).toEqual([
      'Opening weather.md…',
      'Opening day-one.md…',
      'Opening budget.md…',
      'Opening last-year.md…',
      'Opening gear…',
      'Opening day-one…',
      'Opening Packing List…',
      'Opening packing-list…',
      'Opening plan.md…',
    ]);
  });

  test('hands linked attachments to the OS, and a modifier click or an open note acts like a plain click', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedHome('ok-lone-file-attachment-links-');
    const loose = join(home, 'loose');
    const trips = join(loose, 'trips');
    seedFiles(loose, {
      'trips/trip-notes.md': [
        `# ${NOTE_HEADING}`,
        'The [photo](photo.jpg) from the trail.',
        'The [itinerary](itinerary.pdf) for the week.',
        'The [checklist](checklist.txt) by the door.',
        'The [cover](../cover.png) for the album.',
        '<File src="../brochure.pdf" />',
        'See the [weather](weather.md).',
        '',
      ].join('\n\n'),
      'trips/photo.jpg': 'not really a photo',
      'trips/itinerary.pdf': 'not really a PDF',
      'trips/checklist.txt': 'Boots, stove, map.\n',
      'cover.png': 'not really a cover',
      'brochure.pdf': 'not really a brochure',
      'trips/weather.md': '# Weather\n\nRain by noon.\n',
    });
    const photo = realpathSync.native(join(trips, 'photo.jpg'));
    const itinerary = realpathSync.native(join(trips, 'itinerary.pdf'));
    const checklist = realpathSync.native(join(trips, 'checklist.txt'));
    const cover = realpathSync.native(join(loose, 'cover.png'));
    const brochure = realpathSync.native(join(loose, 'brochure.pdf'));
    const weather = {
      file: join(trips, 'weather.md'),
      heading: 'Weather',
      toast: 'Opening weather.md…',
    };

    const app = await launchApp(captureStderrFor, home);
    await waitForWindowByMode(app, 'main');
    const note = await openNote(app, home, join(trips, 'trip-notes.md'));
    await recordOpenedPaths(app);

    await clickToHandOff(note, linkInNote(note, 'photo.jpg'), [photo]);
    await clickToHandOff(note, linkInNote(note, 'itinerary.pdf'), [photo, itinerary]);
    await clickToHandOff(note, linkInNote(note, 'checklist.txt'), [photo, itinerary, checklist]);
    await clickToHandOff(note, linkInNote(note, '../cover.png'), [
      photo,
      itinerary,
      checklist,
      cover,
    ]);
    await clickToHandOff(note, fileCardInNote(note, 'brochure.pdf'), [
      photo,
      itinerary,
      checklist,
      cover,
      brochure,
    ]);

    await closeOpenedNote(
      note,
      await clickToOpenNote(note, linkInNote(note, 'weather.md'), weather, {
        modifiers: ['ControlOrMeta'],
      }),
    );
    const opened = await clickToOpenNote(note, linkInNote(note, 'weather.md'), weather, {
      button: 'middle',
    });
    const openedId = await windowIdOf(app, opened);

    await readyToClick(note);
    const mark = (await toastsShown(note.editor)).length;
    await linkInNote(note, 'weather.md').click({ timeout: 15_000 });
    await expect
      .poll(() => toastsSince(note, mark), {
        timeout: 15_000,
        message: 'the click on a note that is already open showed no "Opening weather.md…"',
      })
      .toEqual(['Opening weather.md…']);
    await expect
      .poll(() => focusedWindowId(app), {
        timeout: 15_000,
        message: 'the window already showing the linked note never came forward',
      })
      .toBe(openedId);
    expect(await loneFileWindowPaths(app)).toEqual(
      [note.file, realpathSync.native(weather.file)].sort(),
    );
    await expectNoteUnchanged(note);

    expect(await openedFiles(app), 'a Markdown link was handed to the OS').toEqual([
      photo,
      itinerary,
      checklist,
      cover,
      brochure,
    ]);
    expect(await toastsShown(note.editor)).toEqual([
      'Opening weather.md…',
      'Opening weather.md…',
      'Opening weather.md…',
    ]);
  });

  test('says why a blocked, missing or unopenable link opened nothing, and calls no linked file missing', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedHome('ok-lone-file-refused-links-');
    const loose = join(home, 'loose');
    const trips = join(loose, 'trips');
    const marked = join(loose, 'marked');
    const itineraryOnThisComputer = join(trips, 'itinerary.pdf');
    const photoAsFileUrl = pathToFileURL(join(trips, 'photo.jpg')).href;
    seedFiles(loose, {
      'trips/trip-notes.md': [
        `# ${NOTE_HEADING}`,
        'The [setup](setup.command) script.',
        `The [itinerary](${itineraryOnThisComputer}) on this computer.`,
        `The [photo](${photoAsFileUrl}) from the trail.`,
        'The [bundle](Bundle.app) of tools.',
        'The [stove notes](setup) for the stove.',
        'The [deleted page](deleted.md) from last year.',
        'The [missing map](missing.pdf) of the coast.',
        'The [idea](../marked/idea.md) for next year.',
        'The [checklist](checklist.txt) by the door.',
        'See the [weather](weather.md).',
        '',
      ].join('\n\n'),
      'trips/setup.command': 'echo never run\n',
      'trips/itinerary.pdf': 'not really a PDF',
      'trips/photo.jpg': 'not really a photo',
      'trips/Bundle.app/Contents/Info.plist': '<plist/>\n',
      'trips/deleted.md': '# Deleted\n\nGone soon.\n',
      'trips/checklist.txt': 'Boots, stove, map.\n',
      'trips/weather.md': '# Weather\n\nRain by noon.\n',
      'marked/idea.md': '# Idea\n\nWalk the whole coast.\n',
    });
    seedExistingBrain(marked, home);
    const checklist = realpathSync.native(join(trips, 'checklist.txt'));
    const photo = realpathSync.native(join(trips, 'photo.jpg'));

    const app = await launchApp(captureStderrFor, home);
    await waitForWindowByMode(app, 'main');
    const note = await openNote(app, home, join(trips, 'trip-notes.md'));
    await recordOpenedPaths(app);
    const dialogsBefore = await recordNativeDialogsSeenByARefusal(app, checklist, {
      timeout: 15_000,
    });
    rmSync(join(trips, 'deleted.md'));
    const listingBefore = listingOf(loose);

    await clickToBeTold(note, linkInNote(note, 'setup.command'), [
      "setup.command can't be opened from here.",
    ]);
    await clickToBeTold(note, linkInNote(note, itineraryOnThisComputer), [
      "itinerary.pdf can't be opened from here.",
    ]);
    await clickToBeTold(note, linkInNote(note, 'Bundle.app'), [
      "Bundle.app can't be opened from here.",
    ]);
    await clickToBeTold(note, linkInNote(note, 'setup'), ["Couldn't find setup."]);
    await clickToBeTold(note, linkInNote(note, 'deleted.md'), [
      'Opening deleted.md…',
      "Couldn't find deleted.md.",
    ]);
    await clickToBeTold(note, linkInNote(note, 'missing.pdf'), ["Couldn't find missing.pdf."]);
    await clickToBeTold(note, linkInNote(note, '../marked/idea.md'), [
      'Opening idea.md…',
      "Couldn't open idea.md.",
    ]);
    await clickToHandOff(note, linkInNote(note, 'checklist.txt'), [checklist]);
    await clickToHandOff(note, linkInNote(note, photoAsFileUrl), [checklist, photo]);

    expect(listingOf(loose), 'a link that could not open created or removed a file').toEqual(
      listingBefore,
    );
    expect(
      (await nativeDialogsShown(app)).slice(dialogsBefore),
      'a link that could not open showed a native dialog',
    ).toEqual([]);
    expect(await toastsShown(note.editor)).toEqual([
      "setup.command can't be opened from here.",
      "itinerary.pdf can't be opened from here.",
      "Bundle.app can't be opened from here.",
      "Couldn't find setup.",
      'Opening deleted.md…',
      "Couldn't find deleted.md.",
      "Couldn't find missing.pdf.",
      'Opening idea.md…',
      "Couldn't open idea.md.",
    ]);

    await readyToClick(note);
    const panelToggle = note.editor.locator(
      '[data-slot="pane-card"][data-pane="editor"] header[data-editor-header] [data-doc-panel-toggle]',
    );
    if ((await panelToggle.getAttribute('aria-expanded', { timeout: 15_000 })) !== 'true') {
      await panelToggle.click({ timeout: 15_000 });
    }
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'true', { timeout: 15_000 });
    await expect(note.editor.getByRole('heading', { name: 'Outline', exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(note.editor.getByRole('tab', { name: 'Comments' })).toHaveCount(0);

    await readyToClick(note);
    await linkInNote(note, 'weather.md').hover({ timeout: 15_000 });
    const popover = note.editor.getByRole('dialog', { name: 'Page link: weather' });
    await expect(
      popover,
      'hovering a link to a file beside the note showed no popover',
    ).toBeVisible({ timeout: 15_000 });
    await expect(popover.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await expect(popover.getByText('Page not found')).toHaveCount(0);
    await expect(popover.getByRole('button', { name: 'Create page' })).toHaveCount(0);
  });

  test('a brain window keeps its folder containment and may not make the single-file request', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedHome('ok-lone-file-brain-containment-');
    const brain = join(home, 'project');
    seedFiles(home, {
      'project/plan.md': '# Plan\n\nThe [brochure](../outside.pdf) sits beside the brain.\n',
      'project/inside.pdf': 'not really a PDF',
      'outside.pdf': 'not really a PDF',
    });
    const inside = realpathSync.native(join(brain, 'inside.pdf'));

    const app = await launchApp(captureStderrFor, home, pickedFoldersEnv(brain));
    const main = await waitForWindowByMode(app, 'main');
    const { brainId } = await openBrainOfFolder(main, brain);
    await showLocalBrain(main, brainId, storedDocumentPath('plan.md'));
    await expect(editorBody(main).getByRole('heading', { name: 'Plan', exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await recordOpenedPaths(app);
    const address = main.url();

    await editorBody(main)
      .getByRole('link', { name: 'Link: ../outside.pdf', exact: true })
      .click({ timeout: 15_000 });
    await expect(
      main.getByRole('dialog', { name: 'Asset reference: ../outside.pdf' }),
      'the click on the link outside the brain never reached the link',
    ).toBeVisible({ timeout: 15_000 });
    expect(main.url(), 'the brain window moved off its page').toBe(address);

    expect(await main.evaluate(() => window.okDesktop?.shell.openAsset('../outside.pdf'))).toEqual({
      ok: false,
      reason: 'path-escape',
    });
    expect(
      await main.evaluate(() =>
        window.okDesktop?.loneFile?.openLink({ text: '../outside.pdf', kind: 'markdown' }),
      ),
    ).toBe('blocked');
    expect(await main.evaluate(() => window.okDesktop?.shell.openAsset('inside.pdf'))).toEqual({
      ok: true,
    });
    expect(
      await openedFiles(app),
      'the brain window handed a file outside its folder to the OS',
    ).toEqual([inside]);
  });

  test('opens a linked file chosen from its native menu the way a click does', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedHome('ok-lone-file-link-menu-');
    const loose = join(home, 'loose');
    const trips = join(loose, 'trips');
    seedFiles(loose, {
      'trips/trip-notes.md': [
        `# ${NOTE_HEADING}`,
        'Pack the [[gear]].',
        'The [[photo.jpg]] from the trail.',
        '',
      ].join('\n\n'),
      'trips/gear.md': '# Gear\n\nBoots and a stove.\n',
      'trips/photo.jpg': 'not really a photo',
    });
    const gear = realpathSync.native(join(trips, 'gear.md'));
    const photo = realpathSync.native(join(trips, 'photo.jpg'));

    const app = await launchApp(captureStderrFor, home);
    await waitForWindowByMode(app, 'main');
    const note = await openNote(app, home, join(trips, 'trip-notes.md'));
    await recordOpenedPaths(app);
    await recordNativeMenus(app);

    const gearMark = (await toastsShown(note.editor)).length;
    const gearMenu = await rightClickForMenu(note, wikiLinkInNote(note, 'gear'));
    await chooseInPoppedMenu(app, { menu: gearMenu, item: OPEN_IN_DEFAULT_APP });
    await expect
      .poll(() => toastsSince(note, gearMark), {
        timeout: 15_000,
        message: `choosing "${OPEN_IN_DEFAULT_APP}" for [[gear]] showed no "Opening gear…"`,
      })
      .toEqual(['Opening gear…']);
    const opened = await waitForLoneFileWindowAt(app, gear, { timeout: 45_000 });
    expect(opened, 'the menu opened its note in the window that showed the link').not.toBe(
      note.editor,
    );
    await expect(opened.getByRole('heading', { name: 'Gear' })).toBeVisible({ timeout: 30_000 });
    expect(await loneFileWindowPaths(app)).toEqual([note.file, gear].sort());
    await expectNoteUnchanged(note);
    expect(
      await openedFiles(app),
      'a Markdown file chosen from the menu was handed to the OS',
    ).toEqual([]);
    await closeOpenedNote(note, opened);

    const photoMenu = await rightClickForMenu(note, wikiLinkInNote(note, 'photo.jpg'));
    await chooseInPoppedMenu(app, { menu: photoMenu, item: OPEN_IN_DEFAULT_APP });
    await expect
      .poll(() => openedFiles(app), {
        timeout: 15_000,
        message:
          'the attachment chosen from the menu was not handed to the OS, or more than it was',
      })
      .toEqual([photo]);
    expect(await loneFileWindowPaths(app)).toEqual([note.file]);
    await expectNoteUnchanged(note);

    expect(await poppedNativeMenus(app)).toHaveLength(2);
    expect(await openedFiles(app)).toEqual([photo]);
    expect(await toastsShown(note.editor)).toEqual(['Opening gear…']);
  });
});
