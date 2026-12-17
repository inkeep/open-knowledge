import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { UPLOAD_PROBLEM_TYPES } from '@inkeep/openknowledge-core/uploads';
import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { setFolderSync } from '@/lib/folder-sync-store';
import {
  uploadCancelledMessage,
  uploadFailureMessage,
  uploadProblemCopy,
  uploadProblemMessage,
} from './upload-failure.ts';
import { uploadFailureText } from './upload-refusal-copy.ts';

describe('uploadFailureMessage', () => {
  test('the unreadable message names the file and does not blame the server', () => {
    const message = uploadFailureMessage('file-unreadable', 'shot.png');
    expect(message).toContain('shot.png');
    expect(message.toLowerCase()).not.toContain('server');
  });

  test('the network message names the file and points at the server', () => {
    const message = uploadFailureMessage('network', 'shot.png');
    expect(message).toContain('shot.png');
    expect(message.toLowerCase()).toContain('server');
  });

  test('the two kinds do not share copy', () => {
    expect(uploadFailureMessage('file-unreadable', 'a.png')).not.toBe(
      uploadFailureMessage('network', 'a.png'),
    );
  });

  test.each([
    ['unreadable', (name: string) => uploadFailureMessage('file-unreadable', name)],
    ['network', (name: string) => uploadFailureMessage('network', name)],
    ['cancelled on leave', (name: string) => uploadCancelledMessage('closed', name)],
    ['cancelled on rename', (name: string) => uploadCancelledMessage('renamed', name)],
  ])('the %s message shows a name with a bidi override escaped', (_kind, message) => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const text = message(`shot${rlo}gnp.exe`);
    expect(text).toContain(`shot${shown}gnp.exe`);
    expect(text).not.toContain(rlo);
  });
});

describe('uploadProblemMessage', () => {
  function problemBody(type: string, title: string, status: number) {
    const parsed = ProblemDetailsSchema.safeParse({
      type,
      title,
      status,
    });
    if (!parsed.success) throw new Error(`fixture is not a valid problem body: ${parsed.error}`);
    return parsed.data;
  }

  test('permission refusals direct the uploader to a brain Owner or Editor for edit access', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:brain-action-permission', 'Forbidden', 403),
    );
    expect(message).toContain('Ask a brain Owner or Editor for edit access');
    expect(message).not.toMatch(/sign.in/i);
  });

  test('a permission refusal of a dropped file names that file and keeps the Owner next step', () => {
    const copy = uploadProblemCopy(
      problemBody('urn:openknowledge:error:brain-action-permission', 'Forbidden', 403),
      'diagram.png',
    );
    expect(copy).toEqual({
      title: 'You do not have permission to upload diagram.png to this brain.',
      description: 'Ask a brain Owner or Editor for edit access.',
    });
  });

  test('changed access directs the uploader to a brain Owner without sign-in recovery', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:brain-action-superseded', 'Access changed', 409),
    );
    expect(message).toContain('Ask a brain Owner to check your access');
    expect(message).not.toMatch(/sign.in/i);
  });

  test('an over-size refusal is reworded for the reader instead of echoing the server title', () => {
    const message = uploadProblemMessage(
      problemBody(
        'urn:openknowledge:error:file-too-large',
        'The file is larger than the maximum upload size.',
        400,
      ),
    );

    expect(message).toBe('This file is too large to upload');
  });

  test('a rate-limit refusal is reworded with the retry the server title omits', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:rate-limited', 'Too many upload requests.', 429),
    );

    expect(message).toBe('Too many uploads at once. Try again in a moment.');
  });

  test('a refusal after a failed open says editing is off instead of echoing the server title', () => {
    const message = uploadProblemMessage(
      problemBody(
        'urn:openknowledge:error:brain-open-failed',
        'The project did not finish opening.',
        503,
      ),
    );

    expect(message).toBe("This brain couldn't finish opening, so editing is off.");
  });

  test('a busy refusal while the brain is still opening says editing starts in a few seconds', () => {
    setBrainOpenState({ phase: 'checking', done: 1, total: 10 });
    onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:brain-busy', 'The project is still opening.', 503),
    );

    expect(message).toBe('Finishing opening. You can edit in a few seconds.');
  });

  test('a busy refusal once the brain is open says the brain is busy', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:brain-busy', 'The project is busy.', 503),
    );

    expect(message).toBe('This brain is busy with other requests. Try again in a moment.');
  });

  test('an upload refused while folder sync is paused names the file and the pause the app holds', () => {
    setFolderSync({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    });
    onTestFinished(() => setFolderSync(undefined));
    const copy = uploadProblemCopy(
      {
        ...problemBody(
          'urn:openknowledge:error:sync-not-active',
          'Folder sync is not active.',
          409,
        ),
        detail: 'Server English that the app must not show.',
      },
      'photo.png',
    );

    expect(uploadFailureText(copy)).toBe(
      "Couldn't upload photo.png. Folder sync is paused. The folder is on feature; this brain syncs from main.",
    );
  });

  test('an upload refused before the app hears of the pause says only that sync is paused', () => {
    const copy = uploadProblemCopy(
      problemBody('urn:openknowledge:error:sync-not-active', 'Folder sync is not active.', 409),
      'photo.png',
    );

    expect(uploadFailureText(copy)).toBe("Couldn't upload photo.png. Folder sync is paused.");
  });

  test('a hash mismatch names the cause the reader can act on, not the digest', () => {
    const message = uploadProblemMessage(
      problemBody(
        'urn:openknowledge:error:content-mismatch',
        'Uploaded bytes did not match the declared hash.',
        400,
      ),
    );

    expect(message).toBe('The file changed while uploading. Try again.');
  });

  test('a storage refusal is reworded for the reader instead of echoing the server title', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:storage-full', 'Storage is full.', 507),
    );

    expect(message).toBe('There is no storage space left for this upload.');
  });

  test('a brain storage quota refusal names the limit in decimal gigabytes', () => {
    const message = uploadProblemMessage({
      ...problemBody('urn:openknowledge:error:storage-quota-exceeded', 'RAW', 507),
      limitBytes: 100_000_000_000,
      usedBytes: 99_000_000_000,
      requestedBytes: 2_000_000_000,
    });

    expect(message).toBe(
      'This file would take the brain past its 100 GB storage limit, so it was not uploaded.',
    );
  });

  test('a too-large refusal formats its limit in the reader language', () => {
    const previous = i18n.locale;
    i18n.load('fr', {});
    i18n.activate('fr');
    try {
      const message = uploadProblemMessage({
        ...problemBody('urn:openknowledge:error:file-too-large', 'RAW', 400),
        limitBytes: 2.5 * 1024 * 1024,
      });

      expect(message).toBe('This file is larger than the 2,5 MiB upload limit.');
    } finally {
      i18n.activate(previous);
    }
  });

  test('a brain storage quota refusal without its figures still names the storage limit', () => {
    const message = uploadProblemMessage(
      problemBody('urn:openknowledge:error:storage-quota-exceeded', 'RAW', 507),
    );

    expect(message).toBe(
      'This file would take the brain past its storage limit, so it was not uploaded.',
    );
  });

  test('an unsupported type names the file, not the host it was refused on', () => {
    const cloud = uploadProblemMessage(
      problemBody(
        'urn:openknowledge:error:unsupported-asset-type',
        'Only image files can be uploaded to a cloud project.',
        415,
      ),
    );
    const local = uploadProblemMessage(
      problemBody('urn:openknowledge:error:unsupported-asset-type', 'Unsupported asset type.', 415),
    );

    expect(cloud).toBe("This file type can't be uploaded. Try a different file.");
    expect(local).toBe(cloud);
  });

  test('a refusal outside the upload URN set still shows the server-supplied title', () => {
    const message = uploadProblemMessage(
      problemBody(
        'urn:openknowledge:error:comments-state-invalid',
        'Comments state is invalid.',
        500,
      ),
    );

    expect(message).toBe('Comments state is invalid.');
  });

  test.for(UPLOAD_PROBLEM_TYPES)(
    'the %s upload refusal has its own copy instead of the server title',
    (type) => {
      const message = uploadProblemMessage(problemBody(type, 'RAW SERVER TITLE', 409));

      expect(message).not.toBe('RAW SERVER TITLE');
      expect(message.length).toBeGreaterThan(10);
    },
  );

  test('the lifecycle refusals a member can hit in the sidebar or editor read as plain language', () => {
    const copy = (type: string, extra: Record<string, unknown> = {}) =>
      uploadProblemMessage({ ...problemBody(type, 'RAW', 409), ...extra });

    expect(copy('urn:openknowledge:error:asset-uploading')).toBe(
      'This file is still uploading. Try again once it finishes.',
    );
    expect(copy('urn:openknowledge:error:upload-not-found', { reason: 'expired' })).toBe(
      'This upload expired before it finished. Add the file again.',
    );
    expect(copy('urn:openknowledge:error:upload-not-found', { reason: 'abandoned' })).toBe(
      'This upload ended before it finished. Add the file again.',
    );
    expect(
      copy('urn:openknowledge:error:asset-name-refused', { nameReason: 'reserved_device_name' }),
    ).toBe('That file name is reserved by the operating system. Rename the file and try again.');
  });
});

describe('uploadProblemCopy for a refused name', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  const RENAME = 'Rename the file and add it again.';
  const refusedName = (fileName: string, data: Record<string, unknown>) =>
    uploadFailureText(
      uploadProblemCopy(
        {
          ...ProblemDetailsSchema.parse({
            type: 'urn:openknowledge:error:asset-name-refused',
            title: 'The file name cannot be used in the destination folder.',
            status: 409,
          }),
          ...data,
        },
        fileName,
      ),
    );

  test.each([
    [
      'reserved_device_name',
      'CON.png',
      {},
      `CON.png is a name the operating system reserves. ${RENAME}`,
    ],
    [
      'trailing_space',
      'notes .txt',
      {},
      `“notes .txt” ends in a space, which a file name cannot. ${RENAME}`,
    ],
    [
      'secret_path',
      '.env',
      {},
      '.env looks like a credentials file, so it was not uploaded. Credentials stay on your computer. If this file holds none, rename it and add it again.',
    ],
    [
      'reserved_path',
      'x.png',
      {},
      'x.png would go in a folder the brain reserves, so it was not uploaded. Add it to a different folder.',
    ],
    [
      'case_clash',
      'photo.png',
      { clashesWith: 'Photo.png' },
      `photo.png clashes with Photo.png, whose name differs only by letter case or accents. ${RENAME}`,
    ],
  ])(
    'a refused %s says what it said before the reasons were published',
    (nameReason, fileName, extra, expected) => {
      expect(refusedName(fileName, { nameReason, ...extra })).toBe(expected);
    },
  );

  test.each([['a_reason_added_later'], ['secret-path'], ['case-clash']])(
    'a refused %s says only that the name cannot be used in this folder',
    (nameReason) => {
      expect(refusedName('photo.png', { nameReason, clashesWith: 'Photo.png' })).toBe(
        `The name photo.png can't be used in this folder. ${RENAME}`,
      );
    },
  );
});
