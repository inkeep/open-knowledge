import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRAIN_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createAssetPublisher } from './asset-publish.ts';
import { createAssetWriter } from './asset-write.ts';
import { createAttachmentFolderSetting } from './attachment-folder-setting.ts';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const BRAIN_URL = `https://worker.example.com/brains/${BRAIN_ID}`;
const OTHER_URL = 'https://worker.example.com/brains/66666666-7777-4888-8999-aaaaaaaaaaaa';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PASTED = 'pasted-20261005-123456.png';

async function readingOf(attachmentFolderPath: string) {
  const answer = await createSettingsReader({
    settings: BRAIN_SETTINGS,
    source: {
      load: async () => ({
        kind: 'stored',
        values: { 'content.attachmentFolderPath': attachmentFolderPath },
      }),
    },
  }).read({ canChange: true });
  return answer.settings['content.attachmentFolderPath'];
}

describe('a desktop write placing a file by the attachment folder it hands', () => {
  let root: string;
  let folder: string;
  let stored: Map<string, string>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-attachment-setting-')));
    folder = join(root, 'bound');
    mkdirSync(folder);
    stored = new Map();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function paste(
    attachmentFolder?: unknown,
    { shown = BRAIN_URL, named = shown }: { shown?: string; named?: string } = {},
  ) {
    const setting = createAttachmentFolderSetting({
      lastKnown: (brainUrl) => stored.get(brainUrl),
      remember: (brainUrl, value) => {
        stored.set(brainUrl, value);
      },
    });
    const writer = createAssetWriter({
      writeRoot: () => ({ kind: 'folder', folder, projectDir: folder }),
      isBound: () => true,
      rememberAttachmentFolder: (brainUrl, handed) => setting.forWrite(brainUrl, handed),
      publisher: createAssetPublisher(),
      onWritten: () => {},
      now: () => new Date('2026-10-05T12:34:56Z'),
    });
    return writer.write(shown, {
      kind: 'asset-write',
      name: 'image.png',
      source: { kind: 'bytes', bytes: new Uint8Array(PNG) },
      target: {
        projectUrl: named,
        uploadLimits: CLOUD_UPLOAD_LIMITS,
        parentDocName: 'notes/page.md',
        linksPage: true,
        intake: 'clipboard_paste',
        ...(attachmentFolder === undefined ? {} : { attachmentFolder }),
      },
    });
  }

  test('a paste lands in the folder its write hands, and a later write that hands none lands there too', async () => {
    await expect(paste(await readingOf('assets'))).resolves.toEqual({
      ok: true,
      path: `assets/${PASTED}`,
      deduped: false,
    });
    expect(readFileSync(join(folder, 'assets', PASTED))).toEqual(PNG);

    await expect(paste()).resolves.toMatchObject({
      ok: true,
      path: 'assets/pasted-20261005-123456-1.png',
    });
  });

  test('a paste whose write hands no folder, for a brain never handed one, lands in the folder named after its page', async () => {
    await expect(paste()).resolves.toEqual({
      ok: true,
      path: `notes/page.assets/${PASTED}`,
      deduped: false,
    });
  });

  test('a folder handed with a write naming another brain than the window shows is refused and applies to neither brain, and one handed for the window own brain applies to that brain only', async () => {
    await expect(
      paste(await readingOf('media'), { shown: BRAIN_URL, named: OTHER_URL }),
    ).resolves.toEqual({ ok: false, reason: 'not-cloud-window' });
    await expect(paste(undefined, { shown: OTHER_URL })).resolves.toMatchObject({
      ok: true,
      path: `notes/page.assets/${PASTED}`,
    });
    await expect(paste()).resolves.toMatchObject({
      ok: true,
      path: 'notes/page.assets/pasted-20261005-123456-1.png',
    });

    await expect(paste(await readingOf('assets'))).resolves.toMatchObject({
      ok: true,
      path: `assets/${PASTED}`,
    });
    await expect(paste(undefined, { shown: OTHER_URL })).resolves.toMatchObject({
      ok: true,
      path: 'notes/page.assets/pasted-20261005-123456-2.png',
    });
  });

  test('a write handing a folder the setting refuses is refused, and nothing is written', async () => {
    await expect(
      paste({ value: '../outside', source: 'chosen', canChange: true }),
    ).resolves.toEqual({ ok: false, reason: 'invalid-request' });
    expect(stored.get(BRAIN_URL)).toBeUndefined();
  });
});
