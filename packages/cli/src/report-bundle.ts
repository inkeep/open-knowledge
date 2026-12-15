import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  ReportBundleLevel as CoreReportBundleLevel,
  ReportBundleSummary as CoreReportBundleSummary,
} from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import {
  type BundleExtraFile,
  type BundleLogger,
  type BundleStateFile,
  collectBugReportLedgerFiles,
  collectShipItLogFiles,
  collectStandardBundle,
  collectUserLogs,
  getLogSelection,
  okBugReportsDir,
  renderBugReportReadme,
} from './commands/bug-report-bundle.ts';
import {
  collectBundle,
  type DesktopMetadata,
  defaultReadDesktopEnv,
  writeBundle,
} from './diagnose/bundle.ts';
import {
  collectDiagnosticReports,
  type DiagnosticReportCollection,
} from './diagnose/diagnostic-reports.ts';
import {
  collectOsTerminationEvidence,
  type OsTerminationEvidence,
  type OsTerminationEvidenceDeps,
} from './diagnose/os-termination-evidence.ts';
import { defaultReadLanguage, type LanguageMetadata } from './report-language.ts';

export type ReportBundleLevel = CoreReportBundleLevel;
export type ReportBundleSummary = CoreReportBundleSummary;

export type CollectReportBundleOptions = (
  | { level: 'standard' }
  | { level: 'full'; diagnosticsRecord: DeviceSettingValue<'diagnostics.record'> }
) & {
  projectDir?: string;
  brainKey?: string | null;
  note?: string;
  redact: boolean;
  outputPath: string;
  extraFiles?: BundleExtraFile[];
  stateFiles?: readonly BundleStateFile[];
  userLogsDir?: string;
  cachesDir?: string;
  diagnosticReportsDir?: string;
  osTerminationEvidenceDeps?: OsTerminationEvidenceDeps;
  bugReportsDir?: string;
  logger?: BundleLogger;
  readDesktopEnv?: () => DesktopMetadata | null;
  readLanguage?: () => LanguageMetadata;
};

export interface ReportBundleResult {
  zipPath: string;
  summary: ReportBundleSummary;
}

async function collectFullBundle(
  opts: Extract<CollectReportBundleOptions, { level: 'full' }>,
  brainDir: string,
  readDesktopEnv: () => DesktopMetadata | null,
  readLanguage: () => LanguageMetadata,
  diagnosticReports: DiagnosticReportCollection,
  osTerminationEvidence: OsTerminationEvidence,
): Promise<ReportBundleResult> {
  const brainSlug = opts.brainKey ?? null;
  const selectedLogs = collectUserLogs(
    brainSlug,
    opts.userLogsDir ?? join(openKnowledgeUserHomeDir(), 'logs'),
  );
  const userLogFiles = selectedLogs.files;
  const shipItLogFiles = collectShipItLogFiles(
    opts.cachesDir ?? join(homedir(), 'Library', 'Caches'),
  );
  const bugReportLedgerFiles = collectBugReportLedgerFiles(
    opts.bugReportsDir ?? okBugReportsDir(),
    opts.logger,
  );
  const collected = await collectBundle({
    contentDir: resolve(brainDir),
    diagnosticsRecord: opts.diagnosticsRecord,
    brainDir,
    redact: opts.redact,
    scrubSecrets: opts.redact,
    note: opts.note,
    extraFiles: opts.extraFiles,
    stateFiles: opts.stateFiles,
    userLogFiles: [...userLogFiles, ...shipItLogFiles],
    userStateFiles: bugReportLedgerFiles,
    diagnosticReports,
    osTerminationEvidence,
    deps: { readDesktopEnv, readLanguage, logger: opts.logger },
  });
  const logSelection = getLogSelection(
    brainSlug,
    selectedLogs.matchingFiles,
    userLogFiles.filter((file) =>
      collected.manifest.files.some((entry) => entry.path === `logs/${basename(file)}`),
    ),
  );
  try {
    mkdirSync(dirname(opts.outputPath), {
      recursive: true,
      mode: cloudStateDirectoryMode(dirname(opts.outputPath)),
    });
    const scrub = collected.manifest.redaction.secretScrub;
    const readme = renderBugReportReadme({
      generatedAt: collected.manifest.createdAt,
      brainSlug,
      logSelection,
      hasBrain: true,
      versionLine: `Schema version: ${collected.manifest.schemaVersion}`,
      manifestName: 'manifest.json',
      files: collected.manifest.files.map((f) => f.path),
      userLogFiles,
      shipItLogFiles,
      bugReportLedgerFiles,
      diagnosticReportFiles: diagnosticReports.files,
      osTerminationEvidence,
      revealDocNames: true,
      redact: opts.redact,
      redactions: scrub?.redactions ?? [],
    });
    await writeBundle({ collected, outputPath: opts.outputPath, readme });
    return {
      zipPath: opts.outputPath,
      summary: {
        level: 'full',
        systemWide: false,
        projectSlug: brainSlug,
        logSelection,
        files: collected.manifest.files.map((f) => f.path),
        redactions: scrub?.redactions ?? [],
        redactedLineCount: scrub?.redactedLineCount ?? 0,
        generatedAt: collected.manifest.createdAt,
      },
    };
  } finally {
    collected.cleanup();
  }
}

export async function collectReportBundle(
  opts: CollectReportBundleOptions,
): Promise<ReportBundleResult> {
  const { projectDir: brainDir } = opts;
  const readDesktopEnv = opts.readDesktopEnv ?? defaultReadDesktopEnv;
  const readLanguage = opts.readLanguage ?? defaultReadLanguage;
  const stateFiles = opts.stateFiles ?? [];
  const resolveDiagnosticReports = (): DiagnosticReportCollection =>
    collectDiagnosticReports(
      opts.diagnosticReportsDir ?? join(homedir(), 'Library', 'Logs', 'DiagnosticReports'),
      new Date(),
    );
  if (opts.level === 'full' && brainDir !== undefined) {
    return collectFullBundle(
      { ...opts, stateFiles },
      brainDir,
      readDesktopEnv,
      readLanguage,
      resolveDiagnosticReports(),
      await collectOsTerminationEvidence(opts.osTerminationEvidenceDeps),
    );
  }
  const { zipPath, summary } = await collectStandardBundle({
    brainDir,
    brainKey: opts.brainKey,
    redact: opts.redact,
    revealDocNames: opts.level === 'full',
    outputPath: opts.outputPath,
    userLogsDir: opts.userLogsDir,
    shipItLogFiles: collectShipItLogFiles(opts.cachesDir ?? join(homedir(), 'Library', 'Caches')),
    bugReportLedgerFiles: collectBugReportLedgerFiles(
      opts.bugReportsDir ?? okBugReportsDir(),
      opts.logger,
    ),
    diagnosticReports: opts.level === 'full' ? resolveDiagnosticReports() : undefined,
    osTerminationEvidence:
      opts.level === 'full'
        ? await collectOsTerminationEvidence(opts.osTerminationEvidenceDeps)
        : undefined,
    logger: opts.logger,
    note: opts.note,
    extraFiles: opts.extraFiles,
    stateFiles,
    desktop: readDesktopEnv(),
    language: readLanguage(),
  });
  return {
    zipPath,
    summary: {
      level: opts.level,
      systemWide: brainDir === undefined && summary.projectSlug === null,
      projectSlug: summary.projectSlug,
      logSelection: summary.logSelection,
      files: summary.files,
      redactions: summary.redactions,
      redactedLineCount: summary.redactedLineCount,
      generatedAt: summary.generatedAt,
    },
  };
}
