import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import type { BrainOpenFailure, FolderOpenAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { openFolderAsBrain, pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

function failureKindOf(
  answer: FolderOpenAnswer,
): BrainOpenFailure['kind'] | FolderOpenAnswer['kind'] {
  return answer.kind === 'failed' ? answer.failure.kind : answer.kind;
}

test.describe('Open Folder refuses folders that are not brains', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the home directory and a drive root are refused, and a folder of notes then opens', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = mkdtempSync(join(tmpdir(), 'ok-open-folder-refusals-'));
    const notes = join(home, 'notes');
    mkdirSync(notes);
    writeFileSync(join(notes, 'welcome.md'), '# Welcome\n\nA folder of notes.\n');

    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(home, parse(home).root, notes) },
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const main = await waitForWindowByMode(app, 'main');

    const homeAnswer = await openFolderAsBrain(main);
    const rootAnswer = await openFolderAsBrain(main);
    expect({ home: failureKindOf(homeAnswer), root: failureKindOf(rootAnswer) }).toEqual({
      home: 'cannot-open',
      root: 'cannot-open',
    });

    expect(await openFolderAsBrain(main)).toMatchObject({ kind: 'ready' });
  });
});
