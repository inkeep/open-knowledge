import {
  CLI_NAME,
  formatStartErrorMarker,
  type LocalImportProgress,
  OPEN_KNOWLEDGE_V0_DOCS_URL,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import type { ImportAgainEvent } from '@inkeep/openknowledge-node-sqlite-host/local-folder';

export type { LocalImportProgress };

export interface ImportProgressPrinter {
  readonly report: (progress: LocalImportProgress) => void;
  readonly finish: () => void;
}

const PERCENT_STEP = 10;

function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

function formatImportProgress(progress: LocalImportProgress, again: boolean): string {
  switch (progress.phase) {
    case 'scanning':
      return again
        ? 'Scanning Markdown files to import them again…'
        : 'Scanning Markdown files for the first import…';
    case 'importing':
      return `Importing documents ${formatCount(progress.done)} of ${formatCount(progress.total)}`;
    case 'verifying':
      return `Verifying the import ${formatCount(progress.done)} of ${formatCount(progress.total)}`;
    case 'activating':
      return 'Finishing the import…';
  }
}

const INTERACTIVE_REDRAW_MS = 100;

export function createImportProgressPrinter(
  write: (text: string) => void,
  interactive: boolean,
  now: () => number = Date.now,
): ImportProgressPrinter {
  let lastPhase: LocalImportProgress['phase'] | undefined;
  let lastPercent = -1;
  let lastRedrawAt = Number.NEGATIVE_INFINITY;
  let lineOpen = false;
  let again = false;
  return {
    report(progress) {
      const percent = progress.total > 0 ? Math.floor((progress.done / progress.total) * 100) : 0;
      const phaseChanged = progress.phase !== lastPhase;
      if (interactive) {
        if (!phaseChanged && now() - lastRedrawAt < INTERACTIVE_REDRAW_MS) return;
        lastPhase = progress.phase;
        lastRedrawAt = now();
        write(`\r\x1b[2K${formatImportProgress(progress, again)}`);
        lineOpen = true;
        return;
      }
      const stepReached =
        Math.floor(percent / PERCENT_STEP) > Math.floor(lastPercent / PERCENT_STEP);
      if (!phaseChanged && !stepReached) return;
      lastPhase = progress.phase;
      lastPercent = phaseChanged ? percent : Math.max(lastPercent, percent);
      write(`${formatImportProgress(progress, again)}\n`);
    },
    finish() {
      if (lineOpen) write('\n');
      lineOpen = false;
      again = true;
      lastPhase = undefined;
      lastPercent = -1;
      lastRedrawAt = Number.NEGATIVE_INFINITY;
    },
  };
}

export interface FirstOpenReport {
  readonly stopping: () => boolean;
  readonly note: (line: string) => void;
  readonly ready: (line: string) => void;
  readonly failed: (line: string) => void;
  readonly fatal: (err: unknown) => void;
}

function hasErrorCode(err: unknown, code: string): err is Error {
  return err instanceof Error && 'code' in err && err.code === code;
}

const LOCAL_HOST_UPGRADE_DOCS_URL = `${OPEN_KNOWLEDGE_V0_DOCS_URL}/reference/local-host-upgrade`;

export function reportFirstOpen(
  opening: Promise<void>,
  report: FirstOpenReport,
  { importAgain = false }: { readonly importAgain?: boolean } = {},
): Promise<void> {
  report.note(
    importAgain
      ? 'Checking the new import. Pages are readable now, and editing starts when the check finishes.'
      : 'Checking the first import. Pages are readable now, and editing starts when the check finishes.',
  );
  return opening.then(
    () => {
      if (!report.stopping()) report.ready('Ready for editing.');
    },
    (err: unknown) => {
      if (report.stopping()) return;
      if (!hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.importCheckFailed)) {
        report.fatal(err);
        return;
      }
      report.failed(err.message);
      report.failed('Pages stay readable, but the brain takes no changes.');
      report.failed(
        `To try again, select Import again in the editor, or stop this server and run ${CLI_NAME} start again. Either way, OpenKnowledge copies each page again and checks the new copies.`,
      );
      report.failed(`Learn more: ${LOCAL_HOST_UPGRADE_DOCS_URL}#when-the-import-check-fails`);
    },
  );
}

export function reportImportAgain(
  event: ImportAgainEvent,
  progress: ImportProgressPrinter,
  report: FirstOpenReport,
): Promise<void> {
  progress.finish();
  if (report.stopping()) return Promise.resolve();
  if (event.kind === 'opening')
    return reportFirstOpen(event.opening, report, { importAgain: true });
  report.fatal(event.error);
  return Promise.resolve();
}

export function isBrainDatabaseMissingError(
  err: unknown,
): err is Error & { readonly databasePath: string; readonly folder: string } {
  return (
    hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.databaseMissing) &&
    'databasePath' in err &&
    typeof err.databasePath === 'string'
  );
}

export function isNewerBrainLocatorError(err: unknown): err is Error {
  return hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.newerRelease);
}

export { isBrainOpenRefusedError } from '@inkeep/openknowledge-core';

export interface LocalHostUpgradeFacts {
  readonly rebuildBackup?: string;
  readonly setAsideDatabase?: string;
  readonly earlierBrainDatabases?: readonly string[];
}

export interface LocalHostUpgradeOpen extends LocalHostUpgradeFacts {
  readonly rebuiltOnThisOpen?: true;
  readonly setAsideOnThisOpen?: true;
  readonly earlierBrainsOnThisOpen?: true;
}

export function upgradeFactsForThisOpen(open: LocalHostUpgradeOpen): LocalHostUpgradeFacts {
  return {
    ...(open.rebuiltOnThisOpen === true && open.rebuildBackup !== undefined
      ? { rebuildBackup: open.rebuildBackup }
      : {}),
    ...(open.setAsideOnThisOpen === true && open.setAsideDatabase !== undefined
      ? { setAsideDatabase: open.setAsideDatabase }
      : {}),
    ...(open.earlierBrainsOnThisOpen === true && open.earlierBrainDatabases !== undefined
      ? { earlierBrainDatabases: open.earlierBrainDatabases }
      : {}),
  };
}

export function formatLocalHostUpgradeNotices(facts: LocalHostUpgradeFacts): string[][] {
  const notices: string[][] = [];
  if (facts.rebuildBackup !== undefined)
    notices.push([
      'Rebuilt this brain from its folder.',
      'Version history, comments, Trash and unsynced edits may be missing.',
      `Keep the backup at ${facts.rebuildBackup}`,
      `Learn more: ${LOCAL_HOST_UPGRADE_DOCS_URL}#recover-a-page-after-a-local-database-rebuild`,
    ]);
  if (facts.setAsideDatabase !== undefined)
    notices.push([
      'An older version of OpenKnowledge had opened this folder. The changes it made here were set aside and are kept in:',
      `  ${facts.setAsideDatabase}`,
      `Learn more: ${LOCAL_HOST_UPGRADE_DOCS_URL}`,
    ]);
  if (facts.earlierBrainDatabases !== undefined && facts.earlierBrainDatabases.length > 0)
    notices.push([
      'An earlier OpenKnowledge brain for this folder is kept at:',
      ...facts.earlierBrainDatabases.map((path) => `  ${path}`),
      'Do not delete it.',
      `Learn more: ${LOCAL_HOST_UPGRADE_DOCS_URL}`,
    ]);
  return notices;
}

export function formatBrainDatabaseMissing(databasePath: string): string[] {
  return [
    "This folder's OpenKnowledge database isn't on this computer.",
    `Expected it at ${databasePath}.`,
    `This happens when a brain folder is copied or synced from another computer, or when ~/${OPENKNOWLEDGE_DIR} was removed.`,
    'Your Markdown files are unchanged. To rebuild the database from them, run:',
    `  ${CLI_NAME} start --reimport`,
  ];
}

export interface BrainFolderCopyNotice {
  readonly folder: string;
  readonly original: string;
  readonly locatorPath: string;
}

export function isBrainFolderCopyError(err: unknown): err is Error & BrainFolderCopyNotice {
  if (!hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.folderCopy)) return false;
  const candidate = err as Error & Partial<BrainFolderCopyNotice>;
  return (
    typeof candidate.folder === 'string' &&
    typeof candidate.original === 'string' &&
    typeof candidate.locatorPath === 'string'
  );
}

export function formatBrainFolderCopy(notice: BrainFolderCopyNotice): string[] {
  return [
    `${notice.folder} holds the same OpenKnowledge brain as ${notice.original}, which still exists.`,
    `Open ${notice.original} instead.`,
    `To use ${notice.folder} as a separate brain, delete ${notice.locatorPath} and run ${CLI_NAME} start again.`,
  ];
}

export interface BrainOpenElsewhereNotice {
  readonly folder: string;
  readonly holderFolder: string | null;
  readonly holderPid: number;
}

export function isBrainOpenElsewhereError(err: unknown): err is Error & BrainOpenElsewhereNotice {
  if (!hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.openElsewhere)) return false;
  const candidate = err as Error & Partial<BrainOpenElsewhereNotice>;
  return (
    typeof candidate.folder === 'string' &&
    (typeof candidate.holderFolder === 'string' || candidate.holderFolder === null) &&
    typeof candidate.holderPid === 'number'
  );
}

export function formatBrainOpenElsewhere(notice: BrainOpenElsewhereNotice): string[] {
  const pid = notice.holderPid > 0 ? ` (pid ${notice.holderPid})` : '';
  return [
    notice.holderFolder === null
      ? `This brain is already open in another OpenKnowledge process${pid}; its folder could not be determined.`
      : `This brain is already open from ${notice.holderFolder}${pid}.`,
    `Close it there, then run ${CLI_NAME} start in ${notice.folder} again.`,
  ];
}

export interface BrainConvertedNotice {
  readonly conversion: { readonly state: 'converting' | 'converted'; readonly projectUrl: string };
}

export function isBrainConvertedError(err: unknown): err is Error & BrainConvertedNotice {
  if (!hasErrorCode(err, LOCAL_BRAIN_OPEN_ERROR_CODES.converted)) return false;
  const candidate = err as Error & Partial<BrainConvertedNotice>;
  return (
    typeof candidate.conversion === 'object' &&
    candidate.conversion !== null &&
    (candidate.conversion.state === 'converting' || candidate.conversion.state === 'converted') &&
    typeof candidate.conversion.projectUrl === 'string'
  );
}

export function formatBrainConvertedMarker(notice: BrainConvertedNotice): string {
  return formatStartErrorMarker({
    kind: 'project-converted',
    conversion: { state: notice.conversion.state, projectUrl: notice.conversion.projectUrl },
  });
}
