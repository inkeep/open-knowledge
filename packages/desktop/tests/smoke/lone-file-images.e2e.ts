import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  configureEphemeralGitRepositories,
  findEphemeralTestBrain,
} from '../support/git-fixture.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { loneFileSessionOf } from './_helpers/lone-file-window';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { editorBody } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const NOTE_HEADING = 'Trip notes';

const PAGE_LIST_READY = 'ok/startup/page-list-ready';

interface SeededImage {
  readonly alt: string;
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly rgb: readonly [number, number, number];
}

const BESIDE_THE_NOTE: SeededImage = {
  alt: 'beach',
  file: 'beach.png',
  width: 32,
  height: 12,
  rgb: [230, 200, 120],
};

const IN_A_SUBFOLDER: SeededImage = {
  alt: 'map',
  file: 'drafts/map.png',
  width: 24,
  height: 40,
  rgb: [40, 110, 200],
};

type ImageOutcome =
  | 'pending'
  | { readonly placeholder: string }
  | {
      readonly shown: {
        readonly origin: string;
        readonly path: string;
        readonly width: number;
        readonly height: number;
      };
    };

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

function solidPng({ width, height, rgb }: SeededImage): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(2, 9);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(width).fill(rgb).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function seedNoteFolder(folder: string): string {
  const note = join(folder, 'note.md');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    note,
    [
      `# ${NOTE_HEADING}`,
      `![${BESIDE_THE_NOTE.alt}](${BESIDE_THE_NOTE.file})`,
      `![${IN_A_SUBFOLDER.alt}](${IN_A_SUBFOLDER.file})`,
      '',
    ].join('\n\n'),
  );
  for (const image of [BESIDE_THE_NOTE, IN_A_SUBFOLDER]) {
    const path = join(folder, image.file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, solidPng(image));
  }
  return note;
}

async function launchApp(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  home: string,
): Promise<ElectronApplication> {
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: { TMPDIR: home, TMP: home, TEMP: home, OK_DESKTOP_E2E_SMOKE: '1' },
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  return app;
}

async function openNote(app: ElectronApplication, home: string, file: string): Promise<Page> {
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
  return editor;
}

async function waitForListingApplied(editor: Page): Promise<void> {
  await editor.waitForFunction(
    (entryName) => performance.getEntriesByName(entryName).length > 0,
    PAGE_LIST_READY,
    { polling: 100, timeout: 30_000 },
  );
  await editor.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestIdleCallback(() => resolve());
      }),
  );
}

async function outcomeOf(editor: Page, alt: string): Promise<ImageOutcome> {
  const body = editorBody(editor);
  const placeholder = body.getByRole('img', {
    name: new RegExp(`^Image (?:not found|couldn't be displayed): ${alt}$`),
  });
  if ((await placeholder.count()) > 0) {
    return { placeholder: (await placeholder.first().getAttribute('aria-label')) ?? '' };
  }
  const image = body.getByRole('img', { name: alt, exact: true });
  if ((await image.count()) !== 1) return 'pending';
  return image.evaluate(async (element): Promise<ImageOutcome> => {
    if (!(element instanceof HTMLImageElement)) return 'pending';
    if (element.hidden || !element.complete || element.naturalWidth === 0) return 'pending';
    const decoded = await element.decode().then(
      () => true,
      () => false,
    );
    const box = element.getBoundingClientRect();
    if (!decoded || box.width === 0 || box.height === 0) return 'pending';
    const source = new URL(element.currentSrc);
    return {
      shown: {
        origin: source.origin,
        path: decodeURIComponent(source.pathname),
        width: element.naturalWidth,
        height: element.naturalHeight,
      },
    };
  });
}

async function outcomes(editor: Page): Promise<Record<string, ImageOutcome>> {
  return {
    [BESIDE_THE_NOTE.alt]: await outcomeOf(editor, BESIDE_THE_NOTE.alt),
    [IN_A_SUBFOLDER.alt]: await outcomeOf(editor, IN_A_SUBFOLDER.alt),
  };
}

function shownFrom(origin: string, image: SeededImage): ImageOutcome {
  return {
    shown: { origin, path: `/${image.file}`, width: image.width, height: image.height },
  };
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('images in a lone-file window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test("shows an image in a subfolder of the note's folder, as it shows the one beside the note", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-lone-file-images-')));
    const note = seedNoteFolder(join(home, 'loose'));

    const app = await launchApp(captureStderrFor, home);
    await waitForWindowByMode(app, 'main');
    const editor = await openNote(app, home, note);
    const { origin } = await loneFileSessionOf(editor);
    await waitForListingApplied(editor);

    await expect
      .poll(() => outcomes(editor), {
        timeout: 30_000,
        message:
          "once the window's own folder listing applied, an image was not shown from the note's folder at its own size",
      })
      .toEqual({
        [BESIDE_THE_NOTE.alt]: shownFrom(origin, BESIDE_THE_NOTE),
        [IN_A_SUBFOLDER.alt]: shownFrom(origin, IN_A_SUBFOLDER),
      });
  });
});
