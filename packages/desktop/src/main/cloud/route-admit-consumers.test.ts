import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { createFolderRouter, createFolderScope, walkFolder } from '@inkeep/openknowledge-daemon';
import { scanFolderForCloud } from '@inkeep/openknowledge-local-brain';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  ROUTE_ADMIT_CASES as CASES,
  type RouteAdmitVerdict as Verdict,
} from '../../../../core/src/route-admit-cases.test-helper.ts';
import { createAssetPublisher } from './asset-publish.ts';
import { createAssetWriter } from './asset-write.ts';
import { isLocallyRenderable } from './render-scheme.ts';

let scratch: string;
let folder: string;
let dropFolder: string;

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-route-admit-consumers-')));
  folder = join(scratch, 'walked');
  dropFolder = join(scratch, 'dropped-into');
  for (const { relPath, bytes } of CASES) {
    mkdirSync(dirname(join(folder, relPath)), { recursive: true });
    writeFileSync(join(folder, relPath), bytes);
  }
  cpSync(folder, dropFolder, { recursive: true });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function verdictsFrom(pages: readonly string[], files: readonly string[]): Map<string, Verdict> {
  const verdicts = new Map<string, Verdict>();
  for (const { relPath } of CASES) verdicts.set(relPath, 'out-of-scope');
  for (const relPath of pages) verdicts.set(relPath, 'page');
  for (const relPath of files) verdicts.set(relPath, 'file');
  return verdicts;
}

const expected = new Map(CASES.map(({ relPath, verdict }) => [relPath, verdict]));

describe('every consumer reaches the shared route-and-admit verdict on one folder', () => {
  test('the daemon folder walk routes each case to the expected lane', async () => {
    const scope = createFolderScope(folder);
    const walk = await walkFolder(folder, createFolderRouter(folder, scope), scope);

    expect(verdictsFrom(walk.document, walk.asset)).toEqual(expected);
  });

  test('the local-project cloud scan sorts each case the same way', async () => {
    const scan = await scanFolderForCloud(folder, {
      projectDir: folder,
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    });

    expect(
      verdictsFrom(scan.documents, [
        ...scan.attachments.map((attachment) => attachment.relPath),
        ...scan.tooLarge,
        ...scan.unstorableNames,
      ]),
    ).toEqual(expected);
  });

  test('the Desktop asset write admits each case dropped at its own path in the synced folder the same way', async () => {
    const writer = createAssetWriter({
      writeRoot: () => ({ kind: 'folder', folder: dropFolder, projectDir: dropFolder }),
      isBound: () => true,
      rememberAttachmentFolder: () => undefined,
      publisher: createAssetPublisher(),
      onWritten: () => {},
    });
    const verdicts = new Map<string, Verdict | string>();
    for (const { relPath, bytes } of CASES) {
      const dir = posix.dirname(relPath);
      const result = await writer.write('https://cloud.example/projects/p', {
        kind: 'asset-write',
        name: posix.basename(relPath),
        source: { kind: 'bytes', bytes },
        target: {
          projectUrl: 'https://cloud.example/projects/p',
          uploadLimits: CLOUD_UPLOAD_LIMITS,
          parentDocName: relPath,
          linksPage: false,
          placement: 'parent_dir',
          folder: dir === '.' ? '' : dir,
        },
      });
      verdicts.set(
        relPath,
        result.ok
          ? result.page === true
            ? 'page'
            : 'file'
          : result.reason === 'name-refused'
            ? 'out-of-scope'
            : result.reason,
      );
    }

    expect(verdicts).toEqual(expected);
  });

  test('the Desktop render scheme renders exactly the name-decided files a page can show inline', () => {
    const decided = CASES.filter(({ rendersByName }) => rendersByName !== undefined);

    expect(decided.length).toBeGreaterThan(0);
    expect(
      Object.fromEntries(decided.map(({ relPath }) => [relPath, isLocallyRenderable(relPath)])),
    ).toEqual(
      Object.fromEntries(decided.map(({ relPath, rendersByName }) => [relPath, rendersByName])),
    );
  });
});
