import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { atomicWriteFile } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import type { PinoLogger } from '@inkeep/openknowledge-server';
import { tracedAtomicFs } from '@inkeep/openknowledge-server/fs-traced';

export const LAST_PORT_FILE = 'last-port';

const RECORD_MAX_BYTES = 16;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface ServeOnLastPortOptions<Served extends { readonly port: number }> {
  readonly recordPath: string;
  readonly port: number | undefined;
  readonly log: PinoLogger;
  readonly logContext: Readonly<Record<string, unknown>>;
  readonly serve: (port: number, anyPortIfUnavailable: boolean) => Promise<Served>;
}

async function readRecord(recordPath: string): Promise<string | undefined> {
  const handle = await open(recordPath, READ_FLAGS);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > RECORD_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(RECORD_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, RECORD_MAX_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readLastPort(
  recordPath: string,
  log: PinoLogger,
  logContext: Readonly<Record<string, unknown>>,
): Promise<number | undefined> {
  let text: string | undefined;
  try {
    text = await readRecord(recordPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      log.info(
        { ...logContext, err: error },
        'The last-port record could not be read, so this start takes a new port',
      );
    return undefined;
  }
  const port = Number(text?.trim());
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  log.info(logContext, 'The last-port record does not hold a port, so this start takes a new port');
  return undefined;
}

export async function serveOnLastPort<Served extends { readonly port: number }>(
  options: ServeOnLastPortOptions<Served>,
): Promise<Served> {
  const { recordPath, log, logContext } = options;
  const lastPort =
    options.port === undefined ? await readLastPort(recordPath, log, logContext) : undefined;
  const served =
    lastPort === undefined
      ? await options.serve(options.port ?? 0, false)
      : await options.serve(lastPort, true);
  const { port } = served;
  await atomicWriteFile(recordPath, `${port}\n`, { fs: tracedAtomicFs, mode: 0o600 }).catch(
    (error: unknown) =>
      log.warn({ ...logContext, port, err: error }, 'Could not write the last-port record'),
  );
  return served;
}
