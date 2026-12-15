import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CancellationToken } from 'electron-updater';
import { GenericDifferentialDownloader } from 'electron-updater/out/differentialDownloader/GenericDifferentialDownloader';
import { describe, expect, onTestFinished, test } from 'vitest';

type RangeExecutor = ConstructorParameters<typeof GenericDifferentialDownloader>[1];
type BlockMap = Parameters<GenericDifferentialDownloader['download']>[0];

const BLOCK = 4096;
const oldBytes = Buffer.concat(['a', 'b', 'c', 'd'].map((c) => Buffer.alloc(BLOCK, c)));
const newBytes = Buffer.concat(['a', 'X', 'c', 'Y'].map((c) => Buffer.alloc(BLOCK, c)));

function blockMap(checksums: string[]): BlockMap {
  return {
    version: '2',
    files: [{ name: 'file', offset: 0, checksums, sizes: checksums.map(() => BLOCK) }],
  };
}

type Answer = 'requested-range' | 'upper-case-unit' | 'whole-file' | 'wrong-range' | 'server-error';

function answerRange(answer: Answer, req: IncomingMessage, res: ServerResponse): void {
  const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  if (answer === 'server-error') {
    res.writeHead(503, { 'content-length': newBytes.length });
    res.end(newBytes);
    return;
  }
  if (answer === 'whole-file' || match === null) {
    res.writeHead(200, { 'content-length': newBytes.length, 'accept-ranges': 'bytes' });
    res.end(newBytes);
    return;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const served = answer === 'wrong-range' ? [0, end - start] : [start, end];
  const body = newBytes.subarray(served[0], served[1] + 1);
  res.writeHead(206, {
    'content-length': body.length,
    'content-range': `${answer === 'upper-case-unit' ? 'Bytes' : 'bytes'} ${served[0]}-${served[1]}/${newBytes.length}`,
  });
  res.end(body);
}

async function downloadAgainst(answer: Answer) {
  const ranges: string[] = [];
  const server = createServer((req, res) => {
    ranges.push(req.headers.range ?? '');
    answerRange(answer, req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const dir = await mkdtemp(join(tmpdir(), 'ok-updater-ranges-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const oldFile = join(dir, 'update.zip');
  const newFile = join(dir, 'next.zip');
  await writeFile(oldFile, oldBytes);

  const executor: Pick<RangeExecutor, 'createRequest' | 'addErrorAndTimeoutHandlers'> = {
    createRequest: (options, callback) => request(options, callback),
    addErrorAndTimeoutHandlers: (req, reject) => req.on('error', reject),
  };
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('range server has no TCP port');
  const downloader = new GenericDifferentialDownloader(
    { size: newBytes.length, sha512: createHash('sha512').update(newBytes).digest('base64') },
    executor as RangeExecutor,
    {
      oldFile,
      newFile,
      newUrl: new URL(`http://127.0.0.1:${address.port}/OpenKnowledge-arm64-mac.zip`),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      requestHeaders: null,
      isUseMultipleRangeRequest: false,
      cancellationToken: new CancellationToken(),
    },
  );
  const outcome = await downloader
    .download(blockMap(['a', 'b', 'c', 'd']), blockMap(['a', 'X', 'c', 'Y']))
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  return { outcome, ranges, newFile };
}

describe('single-range differential download', () => {
  test.each(['requested-range', 'upper-case-unit'] as const)(
    'a host answering with %s yields the new file',
    async (answer) => {
      const { outcome, ranges, newFile } = await downloadAgainst(answer);
      expect(outcome).toEqual({ ok: true });
      expect(ranges).toEqual([
        `bytes=${BLOCK}-${2 * BLOCK - 1}`,
        `bytes=${3 * BLOCK}-${4 * BLOCK - 1}`,
      ]);
      expect(await readFile(newFile)).toEqual(newBytes);
    },
  );

  test.each(['whole-file', 'wrong-range'] as const)(
    'a host answering with %s stops at the first range before writing its body',
    async (answer) => {
      const { outcome, ranges, newFile } = await downloadAgainst(answer);
      expect(outcome).toMatchObject({
        ok: false,
        error: { code: 'ERR_UPDATER_RANGE_NOT_SUPPORTED' },
      });
      expect(ranges).toHaveLength(1);
      expect((await stat(newFile)).size).toBeLessThanOrEqual(BLOCK);
    },
  );

  test('a host answering a range with 503 stops at that range without writing the error body', async () => {
    const { outcome, ranges, newFile } = await downloadAgainst('server-error');
    expect(outcome).toMatchObject({ ok: false, error: { statusCode: 503 } });
    expect(ranges).toHaveLength(1);
    expect((await stat(newFile)).size).toBeLessThanOrEqual(BLOCK);
  });
});
