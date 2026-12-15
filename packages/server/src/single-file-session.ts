import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tracedWriteFile } from './fs-traced.ts';

export const SINGLE_FILE_SETTLE_BUDGET_MS = 2_000;

const SETTLED_RECEIPT_NAME = '.ok-session-settled';

export function singleFileSessionKeepReason(
  sessionDir: string,
  session?: { readonly file?: string },
): string | undefined {
  if (!sessionFolderPresent(sessionDir)) return undefined;
  if (singleFileSessionSettled(sessionDir)) return undefined;
  const file = session?.file === undefined ? 'the open file' : session.file;
  return (
    `[single-file] keeping ${sessionDir} because this session never recorded that its last edits reached ${file}. ` +
    'The folder may contain session state, but this does not confirm a database or unsaved edits are present. ' +
    'Nothing automatically copies that state back into the file. ' +
    `Open ${file} first: if your latest edits are there, you can delete the folder. ` +
    'Otherwise the OS can delete it on its next temp cleanup, so copy the whole folder somewhere safe.'
  );
}

function sessionFolderPresent(sessionDir: string): boolean {
  try {
    statSync(sessionDir);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function singleFileSessionSettled(sessionDir: string): boolean {
  return existsSync(join(sessionDir, SETTLED_RECEIPT_NAME));
}

export interface SingleFileSettleLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export async function recordSingleFileSessionSettled(
  sessionDir: string,
  log: SingleFileSettleLog,
): Promise<boolean> {
  try {
    await tracedWriteFile(join(sessionDir, SETTLED_RECEIPT_NAME), '', { flush: true });
    return true;
  } catch (error) {
    log.warn(
      { err: error, sessionDir },
      '[single-file] the session settled but the receipt could not be written, so its folder is kept on close',
    );
    return false;
  }
}

export async function settleSingleFileSession(
  settle: (budgetMs: number) => Promise<boolean>,
  sessionDir: string,
  log: SingleFileSettleLog,
): Promise<boolean> {
  let settled: boolean;
  try {
    settled = await settle(SINGLE_FILE_SETTLE_BUDGET_MS);
  } catch (error) {
    log.warn(
      { err: error, sessionDir },
      '[single-file] settling the last edits threw, so they may not have reached the file; its folder is kept on close',
    );
    return false;
  }
  if (!settled) {
    log.warn(
      { sessionDir },
      '[single-file] the last edits had not reached the file when the settle budget ran out; its folder is kept on close',
    );
    return false;
  }
  return recordSingleFileSessionSettled(sessionDir, log);
}
