import { describe, expect, test } from 'vitest';
import { refusingExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { clientValidator, jsonSchemaValidator } from '../strict-client.test-helper.ts';
import { execToolConfig } from './definitions/exec.ts';
import { registeredExec } from './exec-tool.test-helper.ts';
import { advertisedOutputJsonSchema } from './shared/open-output.ts';

describe('a strict MCP client and exec reports about assets', () => {
  test('accepts a report whose entries are marked as assets', async () => {
    const exec = registeredExec();

    const result = await exec.handler({
      command: 'mkdir brand && mv img/logo.png brand/ && rm notes.md',
    });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [
        { path: '/brain/brand', op: 'mkdir' },
        {
          path: '/brain/brand/logo.png',
          op: 'rename',
          from: '/brain/img/logo.png',
          kind: 'asset',
        },
        { path: '/brain/notes.md', op: 'delete' },
      ],
    });
    const validation = clientValidator(exec.outputSchema)(result.structuredContent);
    expect(validation.valid, validation.errorMessage).toBe(true);
  });

  test('rejects a report entry carrying a field the schema does not declare', async () => {
    const exec = registeredExec();
    const result = await exec.handler({ command: 'rm img/logo.png' });
    const structured = result.structuredContent ?? {};
    const validate = clientValidator(exec.outputSchema);
    expect(validate(structured).valid).toBe(true);

    const undeclared = {
      ...structured,
      wrote: [{ path: '/brain/img/logo.png', op: 'delete', kind: 'asset', assetId: 'a-1' }],
    };
    const mislabelled = {
      ...structured,
      wrote: [{ path: '/brain/img/logo.png', op: 'delete', kind: 'image' }],
    };

    expect(validate(undeclared).valid).toBe(false);
    expect(validate(mislabelled).valid).toBe(false);
  });

  test('accepts a read of a binary file: files read, a warning with its code, and no refusal', async () => {
    const exec = registeredExec();

    const result = await exec.handler({
      command: 'echo kept > kept.md; cat img/logo.png; grep -r foo .; echo after > after.md',
    });

    expect(result.structuredContent).toMatchObject({
      wrote: [
        { path: '/brain/kept.md', op: 'create' },
        { path: '/brain/after.md', op: 'create' },
      ],
      filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 4 }],
      warnings: [expect.objectContaining({ code: 'file_binary_not_read' })],
    });
    expect(result.structuredContent?.error).toBeUndefined();
    const validate = clientValidator(exec.outputSchema);
    expect(validate(result.structuredContent).valid).toBe(true);

    const undeclared = {
      ...result.structuredContent,
      filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 4, bytes: 'iVBO' }],
    };
    expect(validate(undeclared).valid).toBe(false);
  });
});

describe('exec names the files a command could not read', () => {
  test('lists ten binary files by their link path and counts the rest', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `img/p${index}.png`);
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: Object.fromEntries(names.map((name) => [name, { byteLength: 1 }])),
      }),
    );

    const result = await exec.handler({ command: `cat ${names.join(' ')}` });

    const listed = names
      .slice(0, 10)
      .map((name) => `/${name}`)
      .join(', ');
    expect(result.structuredContent).toMatchObject({
      warnings: [
        {
          code: 'file_binary_not_read',
          detail: `Files ${listed} and 2 more are binary (images, PDFs or other non-text files), so their bytes never enter the shell and reading them there fails with "binary file, not readable as text". A command that names one directly lists it under filesRead to view or download.`,
        },
      ],
    });
    expect(result.structuredContent?.filesRead).toHaveLength(12);
    expect(clientValidator(exec.outputSchema)(result.structuredContent).valid).toBe(true);
  });

  test('names an upload that has not finished and a text file the store could not serve', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'img/up.png': { byteLength: 3, state: 'uploading' },
          'img/clip.mp4': { byteLength: 9, state: 'unfinished' },
          'rows.csv': { byteLength: 2, content: 'a\n' },
        },
        failingAssetReads: ['rows.csv'],
      }),
    );

    const result = await exec.handler({
      command: 'cat img/up.png img/clip.mp4 rows.csv; echo done',
    });

    expect(result.structuredContent).toMatchObject({
      stdout: 'done\n',
      warnings: [
        {
          code: 'file_not_ready',
          detail: 'File /img/up.png is an upload that has not finished, so it cannot be read yet.',
        },
        {
          code: 'file_not_ready',
          detail:
            'File /img/clip.mp4 is an upload that stopped before it finished, so it cannot be read. Upload the file to that path again.',
        },
        {
          code: 'file_read_failed',
          detail: 'Reading /rows.csv failed, so nothing was read from it; retry the command.',
        },
      ],
    });
    expect(result.structuredContent?.error).toBeUndefined();
    expect(result.structuredContent?.filesRead).toBeUndefined();
  });

  test('names each upload cp -r skipped and reports the copies it made as assets', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'img/logo.png': { byteLength: 4 },
          'img/up.png': { byteLength: 3, state: 'uploading' },
          'img/clip.mp4': { byteLength: 9, state: 'unfinished' },
        },
      }),
    );

    const result = await exec.handler({ command: 'cp -r img copy' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [
        { path: '/brain/copy', op: 'mkdir' },
        { path: '/brain/copy/logo.png', op: 'create', kind: 'asset' },
      ],
      warnings: [
        {
          code: 'file_not_copied',
          detail:
            'Upload /img/clip.mp4 stopped before it finished, so cp skipped it. Upload the file again, then copy it.',
        },
        {
          code: 'file_not_copied',
          detail:
            'Upload /img/up.png has not finished, so cp skipped it; copy it once it finishes.',
        },
      ],
    });
    expect(clientValidator(exec.outputSchema)(result.structuredContent).valid).toBe(true);
  });
});

test('exec advertises an optional retry delay in whole seconds', () => {
  const validate = jsonSchemaValidator(advertisedOutputJsonSchema(execToolConfig.outputSchema));
  const error = { code: 'rate-limited', message: 'Request rate limit reached', retryable: true };
  expect(validate({ error }).valid).toBe(true);
  const refusal = (retryAfterSeconds: unknown) => ({
    error: { ...error, data: { appliedNothing: true, retryAfterSeconds } },
  });
  expect(validate(refusal(60)).valid).toBe(true);
  expect(validate(refusal('60')).valid).toBe(false);
  expect(validate(refusal(-1)).valid).toBe(false);
  expect(validate(refusal(1.5)).valid).toBe(false);
});

describe('a strict MCP client and refusals from the store at commit', () => {
  test.each([
    ['not-found', 'moved.md', 'brain-changed', '/brain/moved.md', true],
    ['duplicate', 'moved.md', 'name-collision', '/brain/moved.md', false],
    ['name-collision', 'img/logo-2.png', 'name-collision', '/brain/img/logo-2.png', false],
    ['reserved-name', 'moved.md', 'reserved-path', '/brain/moved.md', false],
    ['asset-uploading', 'img/photo.png', 'asset-uploading', '/brain/img/photo.png', true],
    ['case-clash', 'img/LOGO.png', 'case-clash', '/brain/img/LOGO.png', false],
    ['page-extension', 'img/logo.md', 'page-extension', '/brain/img/logo.md', false],
  ] as const)(
    'a plan refusal %s about %s answers %s naming %s, retryable %s, with nothing applied',
    async (reason, subject, code, path, retryable) => {
      const exec = registeredExec(undefined, refusingExecCommit(reason, subject));

      const result = await exec.handler({ command: 'echo shown && mv notes.md moved.md' });

      expect(result.structuredContent).toMatchObject({
        stdout: '',
        exitCode: 1,
        wrote: [],
        error: { code, retryable, message: expect.stringContaining(path) },
      });
      expect(result.structuredContent).toMatchObject({
        error: { message: expect.stringMatching(/ Nothing was applied\.$/) },
      });
      const validation = clientValidator(exec.outputSchema)(result.structuredContent);
      expect(validation.valid, validation.errorMessage).toBe(true);
    },
  );
});
