import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { freemem, type as osType, platform, release, totalmem, uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  ACP_LAUNCH_FAILURE_LOG,
  BRAIN_DIAGNOSTIC_FILES,
  type BundleLogSelection,
  type BundleManifest,
  type BundleRedaction,
  OPENKNOWLEDGE_DIR,
  openKnowledgeUserHomeDisplayPath,
  REPORT_SENT_MARKER_SUFFIX,
  REPORT_SIDECAR_BUNDLE_DIR,
  SERVER_CRASH_LOG,
  SPAWN_ERROR_LOG,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { MAX_BUNDLED_LEDGER_REPORTS } from '@inkeep/openknowledge-core/logger-types';
import {
  BRAIN_LOGS_FOLDER,
  EARLIER_PROJECT_LOGS_FOLDER,
  okBrainLogsDir,
  okEarlierProjectLogsDir,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import { withHiddenWindowsConsole } from '@inkeep/openknowledge-server/cli-support';
import type { ZipFile } from 'yazl';
import type { DesktopMetadata } from '../diagnose/bundle.ts';
import {
  type DiagnosticReportCollection,
  prepareDiagnosticReportText,
  renderDiagnosticReportsStatus,
} from '../diagnose/diagnostic-reports.ts';
import {
  OS_TERMINATION_EVIDENCE_PATH,
  type OsTerminationEvidence,
  renderOsTerminationEvidence,
} from '../diagnose/os-termination-evidence.ts';
import type { LanguageMetadata } from '../report-language.ts';
import { redactContent, SECRET_PATTERN_NAMES } from './bug-report-redact.ts';
import { DESKTOP_BUNDLE_ID } from './desktop-dispatch.ts';

export function okBugReportsDir(): string {
  return join(openKnowledgeUserHomeDir(), 'bug-reports');
}

export function defaultBugReportZipPath(now: Date = new Date()): string {
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  const dir = okBugReportsDir();
  const base = `${timestamp}-bugreport`;
  let candidate = join(dir, `${base}.zip`);
  for (let counter = 2; existsSync(candidate); counter += 1) {
    candidate = join(dir, `${base}-${counter}.zip`);
  }
  return candidate;
}

export interface BundleLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface BundleExtraFile {
  sourcePath: string;
  zipName?: string;
  scrubbed?: Omit<BundleRedaction, 'file'>;
}

export interface BundleStateFile {
  readonly name: string;
  readonly content: string;
}

const HOST_STATE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function hostStateFileEntry(
  stateFile: BundleStateFile,
  taken: (entry: string) => boolean,
  logger: BundleLogger | undefined,
): string | null {
  if (!HOST_STATE_FILE_NAME.test(stateFile.name)) {
    logger?.warn({ reason: 'not-a-file-name' }, 'bug-report: skipped host state file');
    return null;
  }
  const entry = `state/${stateFile.name}`;
  if (taken(entry)) {
    logger?.warn({ reason: 'name-taken' }, 'bug-report: skipped host state file');
    return null;
  }
  return entry;
}

export function scrubbedExtraAudit(extra: BundleExtraFile, file: string): BundleRedaction | null {
  const { scrubbed } = extra;
  return scrubbed !== undefined && scrubbed.patterns.length > 0
    ? { file, lineCount: scrubbed.lineCount, patterns: [...scrubbed.patterns] }
    : null;
}

export interface CollectStandardBundleOptions {
  brainDir?: string;
  brainKey?: string | null;
  redact: boolean;
  revealDocNames?: boolean;
  outputPath: string;
  userLogsDir?: string;
  shipItLogFiles?: string[];
  bugReportLedgerFiles?: string[];
  diagnosticReports?: DiagnosticReportCollection;
  osTerminationEvidence?: OsTerminationEvidence;
  note?: string;
  extraFiles?: BundleExtraFile[];
  stateFiles?: readonly BundleStateFile[];
  desktop?: DesktopMetadata | null;
  language?: LanguageMetadata | null;
  logger?: BundleLogger;
}

interface StandardBundleSummary {
  projectSlug: string | null;
  logSelection: BundleLogSelection;
  files: string[];
  redactions: BundleRedaction[];
  redactedLineCount: number;
  generatedAt: string;
}

export interface StandardBundleResult {
  zipPath: string;
  summary: StandardBundleSummary;
}

function collectSysinfo(): Record<string, unknown> {
  const info: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    platform: platform(),
    osType: osType(),
    osRelease: release(),
    hostname: '[redacted]',
    uptime: uptime(),
    freeMem: freemem(),
    totalMem: totalmem(),
    nodeVersion: process.version,
    bunVersion: process.versions.bun ?? null,
    v8Version: process.versions.v8 ?? null,
    pid: process.pid,
  };

  try {
    const ver = execSync(
      'sw_vers -productVersion 2>/dev/null',
      withHiddenWindowsConsole({ encoding: 'utf8' }),
    ).trim();
    info.macosVersion = ver;
  } catch {}

  try {
    const pkgPath = join(__dirname, '..', '..', 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      info.okVersion = pkg.version;
    }
  } catch {}

  return info;
}

const USER_LOG_FAMILIES = [
  { prefix: 'cli', brainTagged: true },
  { prefix: 'desktop', brainTagged: false },
  { prefix: 'mcp', brainTagged: false },
] as const satisfies readonly { prefix: string; brainTagged: boolean }[];

function isBrainTaggable(file: string): boolean {
  const name = basename(file);
  return USER_LOG_FAMILIES.some((f) => f.brainTagged && name.startsWith(`${f.prefix}.`));
}

export interface CollectedLogs {
  files: string[];
  matchingFiles: string[];
}

export { DESKTOP_BUNDLE_ID };

const SHIPIT_LOG_STREAMS = ['ShipIt_stderr.log', 'ShipIt_stdout.log'] as const;

const SHIPIT_LOG_FILES_PER_STREAM = 4;

export function collectShipItLogFiles(
  cachesDir: string,
  bundleId: string = DESKTOP_BUNDLE_ID,
): string[] {
  const shipItDir = join(cachesDir, `${bundleId}.ShipIt`);
  if (!existsSync(shipItDir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(shipItDir);
  } catch {
    return [];
  }

  return SHIPIT_LOG_STREAMS.flatMap((stream) =>
    entries
      .map((entry) => {
        if (entry === stream) return { entry, suffix: -1 };
        if (!entry.startsWith(`${stream}.`)) return null;
        const suffix = entry.slice(stream.length + 1);
        return /^\d+$/.test(suffix) ? { entry, suffix: Number(suffix) } : null;
      })
      .filter((match) => match !== null)
      .map((match) => {
        const path = join(shipItDir, match.entry);
        return { path, suffix: match.suffix, mtimeMs: readMtimeMs(path) };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.suffix - a.suffix)
      .slice(0, SHIPIT_LOG_FILES_PER_STREAM)
      .map((match) => match.path),
  );
}

function readMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function collectBugReportLedgerFiles(
  bugReportsDir: string,
  logger?: BundleLogger,
): string[] {
  let names: string[];
  try {
    names = readdirSync(bugReportsDir);
  } catch (err) {
    const errCode = errnoCodeOrUnknown(err);
    if (errCode !== 'ENOENT') {
      logger?.warn({ errCode }, 'bug-report: could not read the bug-report ledger');
    }
    return [];
  }
  const byReport = new Map<string, string[]>();
  for (const name of names.filter((name) => name.endsWith('.yaml')).sort()) {
    const base = name.endsWith(REPORT_SENT_MARKER_SUFFIX)
      ? name.slice(0, -REPORT_SENT_MARKER_SUFFIX.length)
      : name.slice(0, -'.yaml'.length);
    const files = byReport.get(base);
    if (files === undefined) byReport.set(base, [name]);
    else files.push(name);
  }
  return [...byReport.values()]
    .slice(-MAX_BUNDLED_LEDGER_REPORTS)
    .flat()
    .map((name) => join(bugReportsDir, name));
}

export function collectUserLogs(brainSlug: string | null, logsDir: string): CollectedLogs {
  if (!existsSync(logsDir)) return { files: [], matchingFiles: [] };

  const files = readdirSync(logsDir)
    .filter((f) => f.endsWith('.log') || /\.log\.\d+$/.test(f))
    .map((f) => join(logsDir, f));

  if (!brainSlug) return { files, matchingFiles: [] };

  const taggable = files.filter(isBrainTaggable);
  const unreadable: string[] = [];
  const matching = taggable.filter((f) => {
    try {
      const text = readFileSync(f, 'utf8');
      return text.includes(`"brain":"${brainSlug}"`);
    } catch {
      unreadable.push(f);
      return false;
    }
  });

  if (matching.length === 0) return { files, matchingFiles: [] };

  const kept = new Set([...matching, ...unreadable]);
  return {
    files: files.filter((f) => !isBrainTaggable(f) || kept.has(f)),
    matchingFiles: matching,
  };
}

export function getLogSelection(
  brainSlug: string | null,
  matchingFiles: readonly string[],
  includedFiles: readonly string[],
): BundleLogSelection {
  if (brainSlug === null) return 'unscoped';
  return matchingFiles.some((file) => includedFiles.includes(file)) ? 'matched' : 'widened';
}

function collectLockDir(cwd: string): { files: string[] } {
  const lockDir = join(brainStateRoot(cwd), OPENKNOWLEDGE_DIR, 'local');
  if (!existsSync(lockDir)) return { files: [] };

  const candidates = ['server.lock', SERVER_CRASH_LOG, ACP_LAUNCH_FAILURE_LOG];
  const found = candidates.map((f) => join(lockDir, f)).filter((f) => existsSync(f));

  return { files: found };
}

interface BrainDiagnostics {
  readonly files: string[];
  readonly earlierFiles: string[];
  readonly legacyFiles: string[];
}

const NO_BRAIN_DIAGNOSTICS: BrainDiagnostics = { files: [], earlierFiles: [], legacyFiles: [] };

function collectBrainDiagnostics(
  brainDir: string,
  filenames: readonly string[],
  legacyDir: string,
): BrainDiagnostics {
  const currentDir = okBrainLogsDir(brainDir);
  const earlierDir = okEarlierProjectLogsDir(brainDir);
  const files: string[] = [];
  const earlierFiles: string[] = [];
  const legacyFiles: string[] = [];
  for (const filename of filenames) {
    const current = join(currentDir, filename);
    const earlier = join(earlierDir, filename);
    const legacy = join(legacyDir, filename);
    const hasCurrent = existsSync(current);
    const hasEarlier = existsSync(earlier);
    if (hasCurrent) files.push(current);
    if (hasEarlier) (hasCurrent ? earlierFiles : files).push(earlier);
    if (existsSync(legacy)) (hasCurrent || hasEarlier ? legacyFiles : files).push(legacy);
  }
  return { files, earlierFiles, legacyFiles };
}

const SWEPT_NAME_KEYS: ReadonlySet<string> = new Set(['docName', 'doc.name', 'documentName']);

function pseudonymizeDocNames(content: string): { text: string; count: number } {
  let count = 0;
  const digests = new Map<string, string>();
  const swept = new Map<string, string>();
  let text = content.replace(
    /("(docName|doc\.name|documentName|assetName|assetPath|targetFolder)"\s*:\s*")((?:[^"\\]|\\.)*)"/g,
    (_match, prefix: string, key: string, value: string) => {
      count += 1;
      let digest = digests.get(value);
      if (digest === undefined) {
        digest = `doc#${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
        digests.set(value, digest);
      }
      if (SWEPT_NAME_KEYS.has(key)) swept.set(value, digest);
      return `${prefix}${digest}"`;
    },
  );

  for (const [value, digest] of [...swept].sort(([a], [b]) => b.length - a.length)) {
    if (value.length === 0 || !text.includes(value)) continue;
    const parts = text.split(value);
    count += parts.length - 1;
    text = parts.join(digest);
  }

  return { text, count };
}

function addTextEntry(args: {
  zipfile: ZipFile;
  name: string;
  content: string;
  redact: boolean;
  revealDocNames?: boolean;
  bundleFiles: string[];
  redactions: BundleRedaction[];
}): void {
  const content = args.revealDocNames ? args.content : pseudonymizeDocNames(args.content).text;
  if (args.redact) {
    const { redacted, patterns, lineCount } = redactContent(content);
    args.zipfile.addBuffer(Buffer.from(redacted, 'utf8'), args.name);
    args.bundleFiles.push(args.name);
    if (patterns.length > 0) {
      args.redactions.push({ file: args.name, lineCount, patterns });
    }
  } else {
    args.zipfile.addBuffer(Buffer.from(content, 'utf8'), args.name);
    args.bundleFiles.push(args.name);
  }
}

function addContentFiles(args: {
  zipfile: ZipFile;
  files: string[];
  prefix: string;
  redact: boolean;
  revealDocNames?: boolean;
  bundleFiles: string[];
  redactions: BundleRedaction[];
  logger?: BundleLogger;
}): void {
  for (const file of args.files) {
    try {
      const raw = readFileSync(file, 'utf8');
      addTextEntry({
        zipfile: args.zipfile,
        name: `${args.prefix}/${basename(file)}`,
        content: file.endsWith('.ips') ? prepareDiagnosticReportText(raw) : raw,
        redact: args.redact,
        revealDocNames: args.revealDocNames,
        bundleFiles: args.bundleFiles,
        redactions: args.redactions,
      });
    } catch (err) {
      args.logger?.warn({ file, prefix: args.prefix, err }, 'bug-report: skipped unreadable file');
    }
  }
}

export interface BugReportReadmeInput {
  readonly generatedAt: string;
  readonly brainSlug: string | null;
  readonly logSelection: BundleLogSelection;
  readonly hasBrain: boolean;
  readonly versionLine: string;
  readonly manifestName: string;
  readonly files: readonly string[];
  readonly userLogFiles: readonly string[];
  readonly shipItLogFiles: readonly string[];
  readonly bugReportLedgerFiles: readonly string[];
  readonly diagnosticReportFiles: readonly string[];
  readonly osTerminationEvidence: OsTerminationEvidence | undefined;
  readonly revealDocNames: boolean;
  readonly redact: boolean;
  readonly redactions: readonly BundleRedaction[];
}

const DETAILED_ENTRY = /^(?:earlier\/|legacy\/)?(?:telemetry|state)\//;

export function renderBugReportReadme(input: BugReportReadmeInput): string {
  const { files, brainSlug, logSelection, redact, redactions } = input;
  const entriesFrom = (sources: readonly string[], prefix: string): string[] => {
    const names = new Set(sources.map((f) => `${prefix}/${basename(f)}`));
    return files.filter((f) => names.has(f));
  };

  const totalRedacted = redactions.reduce((sum, r) => sum + r.lineCount, 0);

  const installerLogEntries = entriesFrom(input.shipItLogFiles, 'logs');
  const shipItEntryNames = new Set(installerLogEntries);
  const ledgerEntries = entriesFrom(input.bugReportLedgerFiles, REPORT_SIDECAR_BUNDLE_DIR);
  const diagnosticReportEntries = entriesFrom(input.diagnosticReportFiles, 'diagnostic-reports');
  const osTerminationEvidenceDisclosed = (input.osTerminationEvidence?.events.length ?? 0) > 0;

  const userWideLogEntries =
    input.hasBrain || logSelection !== 'unscoped'
      ? entriesFrom(input.userLogFiles, 'logs').filter(
          (f) => !shipItEntryNames.has(f) && (logSelection !== 'matched' || !isBrainTaggable(f)),
        )
      : [];

  const disclosedElsewhere = new Set([
    ...ledgerEntries,
    ...(osTerminationEvidenceDisclosed ? [OS_TERMINATION_EVIDENCE_PATH] : []),
  ]);
  const detailedEntries = files.filter((f) => DETAILED_ENTRY.test(f) && !disclosedElsewhere.has(f));

  const diagnosticReportCaveat =
    diagnosticReportEntries.length > 0
      ? [
          'Crash reports under diagnostic-reports/ are rewritten on the way in,',
          'independently of this setting: escaped path separators are normalised',
          'so the scrub above can read them, and the identifiers that link this',
          "machine's bundles to each other are replaced. Nothing else is changed;",
          'they are not byte-identical to the files macOS wrote.',
        ]
      : [];

  const noRedactDisclosure =
    diagnosticReportCaveat.length > 0
      ? [
          'Redaction was disabled for this bundle; file contents are unmodified,',
          'with one exception.',
          ...diagnosticReportCaveat,
        ]
      : ['Redaction was disabled for this bundle; file contents are unmodified.'];

  return [
    '# Bug Report Bundle',
    '',
    `Generated: ${input.generatedAt}`,
    `Project: ${brainSlug ?? '(unscoped)'}`,
    ...(logSelection === 'unscoped'
      ? ['This collection was not scoped to a brain. Every eligible log was collected.']
      : [
          'This report was requested for the brain identified by the key above.',
          ...(logSelection === 'matched'
            ? [
                'The listed CLI logs mention the requested brain. Each is a whole file and can contain records from other brains.',
                'CLI logs that do not mention the requested brain were left out.',
              ]
            : [
                'No CLI log mentioned the requested brain, so every eligible log was collected. The collected logs are whole files and can contain records from other brains.',
              ]),
        ]),
    ...(input.hasBrain
      ? [
          `Project diagnostic source: ${openKnowledgeUserHomeDisplayPath('logs', BRAIN_LOGS_FOLDER)}, and ${openKnowledgeUserHomeDisplayPath('logs', EARLIER_PROJECT_LOGS_FOLDER)} from earlier releases (current product only).`,
          `Entries under earlier/ come from ${openKnowledgeUserHomeDisplayPath('logs', EARLIER_PROJECT_LOGS_FOLDER)} and entries under legacy/ from the project's own .openknowledge/local folder. An entry with neither prefix comes from ${openKnowledgeUserHomeDisplayPath('logs', BRAIN_LOGS_FOLDER)}; when that folder has no copy it comes from ${openKnowledgeUserHomeDisplayPath('logs', EARLIER_PROJECT_LOGS_FOLDER)}, then from the project's .openknowledge/local folder.`,
        ]
      : []),
    input.versionLine,
    '',
    '## Contents',
    '',
    ...files.map((f) => `- ${f}`),
    '',
    '## Privacy',
    '',
    ...(input.revealDocNames
      ? [
          'Full level: this bundle carries more than a standard-level bundle.',
          'Where they were available, it adds the telemetry this project',
          'recorded, the state of its running server, and runtime details such',
          'as the app and Node.js versions. Document names are not redacted:',
          'they appear in cleartext throughout this bundle, in logs, telemetry',
          'and state alike, where a standard-level bundle replaces the document',
          'names it finds with a digest.',
          ...(detailedEntries.length > 0
            ? [
                'Telemetry and state entries not named below:',
                ...detailedEntries.map((f) => `- ${f}`),
              ]
            : []),
          '',
        ]
      : []),
    ...(userWideLogEntries.length > 0
      ? [
          'Scope: some collected logs are user-wide rather than project-scoped.',
          'These are written once per machine per day and can contain activity',
          'from other projects open on this machine, including captured console',
          'output:',
          ...userWideLogEntries.map((f) => `- ${f}`),
          '',
        ]
      : []),
    ...(installerLogEntries.length > 0
      ? [
          'Installer logs: written by the macOS update helper rather than by',
          'OpenKnowledge itself, and machine-wide rather than scoped to any one',
          'project. They record the install and update history of this app on',
          'this machine. Only this app is collected, never other applications',
          'that use the same update mechanism:',
          ...installerLogEntries.map((f) => `- ${f}`),
          '',
        ]
      : []),
    ...(diagnosticReportEntries.length > 0
      ? [
          'Crash reports: written by macOS itself rather than by OpenKnowledge,',
          'and machine-wide rather than scoped to any one project. They record',
          'why the operating system ended a process of this app — the signal or',
          'exception, the code-signing verdict, and whatever text the process',
          'left behind as it died. They also carry machine details the OS puts',
          'in every report: the account uid, the Mac model, and the name of the',
          'process that launched this app, which on a managed machine can be',
          "internal tooling. The identifiers that would link this machine's",
          'bundles to each other are replaced before bundling. Only this',
          "app's own reports are collected, never another application's, though",
          'a report of ours still names the processes it ran alongside:',
          ...diagnosticReportEntries.map((f) => `- ${f}`),
          '',
        ]
      : []),
    ...(osTerminationEvidenceDisclosed
      ? [
          "Termination records: read from the operating system's own logs, covering",
          'the last 7 days, to explain an exit the app could not record itself. On',
          'macOS: the memory-pressure (jetsam) reports',
          "that list processes of this app, with each one's memory use and whether",
          'it was killed. On Linux: kernel and systemd-oomd out-of-memory kills of',
          'this app, as structured fields with the machine name, cgroup paths and',
          "user id left out, plus display-connection errors this app's desktop",
          "process wrote to the user's own journal, with Chromium's message cut to",
          '200 characters. On Windows: crash and hang records for this app with',
          'file paths left out, plus the time of every shutdown, restart, power',
          'loss and low-memory warning on the machine, whatever caused it:',
          `- ${OS_TERMINATION_EVIDENCE_PATH}`,
          '',
        ]
      : []),
    ...(ledgerEntries.length > 0
      ? [
          'Send history: a small record for each bug report previously generated',
          'on this machine — when it was generated, whether sending it',
          'succeeded, why it failed if it did, and the secret-scrubbed note',
          'written for it. This is what makes a failed send diagnosable at all.',
          'It is machine-wide rather than scoped to this project, so it',
          'names the other projects reports were filed from and carries their',
          'notes, including notes of reports that were never sent:',
          ...ledgerEntries.map((f) => `- ${f}`),
          '',
        ]
      : []),
    ...(redact
      ? [
          'This bundle was auto-redacted before packaging.',
          `Patterns checked: ${SECRET_PATTERN_NAMES.join(', ')}`,
          totalRedacted > 0
            ? `${totalRedacted} line(s) were scrubbed across ${redactions.length} file(s).`
            : 'No redactions were needed.',
          `See ${input.manifestName} for the full redaction audit report.`,
          ...diagnosticReportCaveat,
          ...(input.revealDocNames ? [] : ['', 'This bundle is safe to attach to a GitHub issue.']),
        ]
      : noRedactDisclosure),
  ].join('\n');
}

export async function collectStandardBundle(
  opts: CollectStandardBundleOptions,
): Promise<StandardBundleResult> {
  const { redact, outputPath, logger } = opts;
  const revealDocNames = opts.revealDocNames ?? false;
  const userLogsDir = opts.userLogsDir ?? join(openKnowledgeUserHomeDir(), 'logs');
  const brainSlug = opts.brainKey ?? null;

  mkdirSync(dirname(outputPath), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(outputPath)),
  });

  logger?.info({ projectSlug: brainSlug }, 'gathering diagnostic data');

  const sysinfo = collectSysinfo();
  sysinfo.desktop = opts.desktop ?? null;
  sysinfo.language = opts.language ?? null;
  const { files: logFiles, matchingFiles } = collectUserLogs(brainSlug, userLogsDir);
  const { files: lockFiles } = opts.brainDir ? collectLockDir(opts.brainDir) : { files: [] };
  const {
    files: localSinkFiles,
    earlierFiles: earlierLocalSinkFiles,
    legacyFiles: legacyLocalSinkFiles,
  } = opts.brainDir
    ? collectBrainDiagnostics(
        opts.brainDir,
        [BRAIN_DIAGNOSTIC_FILES.logsCurrent, BRAIN_DIAGNOSTIC_FILES.logsPrevious],
        join(opts.brainDir, OPENKNOWLEDGE_DIR, 'local', 'logs'),
      )
    : NO_BRAIN_DIAGNOSTICS;
  const {
    files: spawnErrorFiles,
    earlierFiles: earlierSpawnErrorFiles,
    legacyFiles: legacySpawnErrorFiles,
  } = opts.brainDir
    ? collectBrainDiagnostics(
        opts.brainDir,
        [SPAWN_ERROR_LOG],
        join(opts.brainDir, OPENKNOWLEDGE_DIR, 'local'),
      )
    : NO_BRAIN_DIAGNOSTICS;
  const shipItFiles = opts.shipItLogFiles ?? [];
  const diagnosticReportFiles = opts.diagnosticReports?.files ?? [];

  logger?.info(
    {
      logFileCount: logFiles.length,
      lockFileCount:
        lockFiles.length +
        spawnErrorFiles.length +
        earlierSpawnErrorFiles.length +
        legacySpawnErrorFiles.length,
      localSinkFileCount:
        localSinkFiles.length + earlierLocalSinkFiles.length + legacyLocalSinkFiles.length,
      shipItLogFileCount: shipItFiles.length,
      diagnosticReportCount: diagnosticReportFiles.length,
    },
    'files collected',
  );

  const redactions: BundleRedaction[] = [];
  const bundleFiles: string[] = [];

  const { ZipFile } = await import('yazl');
  const zipfile = new ZipFile();

  addContentFiles({
    zipfile,
    files: [...logFiles, ...shipItFiles],
    prefix: 'logs',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  const selectedLogSelection = getLogSelection(
    brainSlug,
    matchingFiles,
    logFiles.filter((file) => bundleFiles.includes(`logs/${basename(file)}`)),
  );
  addContentFiles({
    zipfile,
    files: [...lockFiles, ...spawnErrorFiles],
    prefix: 'lockdir',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: localSinkFiles,
    prefix: 'local-logs',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: earlierLocalSinkFiles,
    prefix: 'earlier/local-logs',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: earlierSpawnErrorFiles,
    prefix: 'earlier/lockdir',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: legacyLocalSinkFiles,
    prefix: 'legacy/local-logs',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: legacySpawnErrorFiles,
    prefix: 'legacy/lockdir',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });
  addContentFiles({
    zipfile,
    files: opts.bugReportLedgerFiles ?? [],
    prefix: REPORT_SIDECAR_BUNDLE_DIR,
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });

  addContentFiles({
    zipfile,
    files: diagnosticReportFiles,
    prefix: 'diagnostic-reports',
    redact,
    revealDocNames,
    bundleFiles,
    redactions,
    logger,
  });

  for (const extra of opts.extraFiles ?? []) {
    try {
      const raw = readFileSync(extra.sourcePath);
      const name = `extra/${extra.zipName ?? basename(extra.sourcePath)}`;
      zipfile.addBuffer(raw, name);
      bundleFiles.push(name);
      const audit = scrubbedExtraAudit(extra, name);
      if (audit !== null) redactions.push(audit);
    } catch (err) {
      logger?.warn(
        { sourcePath: extra.sourcePath, err },
        'extra file unreadable; omitted from bundle',
      );
    }
  }

  if (opts.note) {
    addTextEntry({
      zipfile,
      name: 'note.txt',
      content: opts.note,
      redact,
      revealDocNames,
      bundleFiles,
      redactions,
    });
  }

  const diagnosticReportEntryNames = new Set(
    diagnosticReportFiles.map((f) => `diagnostic-reports/${basename(f)}`),
  );
  const diagnosticReportEntries = bundleFiles.filter((f) => diagnosticReportEntryNames.has(f));
  const diagnosticReportsStatus =
    opts.diagnosticReports === undefined
      ? 'not-collected (no collection attempted)'
      : renderDiagnosticReportsStatus(opts.diagnosticReports, diagnosticReportEntries.length);
  zipfile.addBuffer(
    Buffer.from(`${diagnosticReportsStatus}\n`, 'utf8'),
    'state/diagnostic-reports-status.txt',
  );
  bundleFiles.push('state/diagnostic-reports-status.txt');
  addTextEntry({
    zipfile,
    name: OS_TERMINATION_EVIDENCE_PATH,
    content: renderOsTerminationEvidence(opts.osTerminationEvidence),
    redact,
    revealDocNames: true,
    bundleFiles,
    redactions,
  });
  for (const stateFile of opts.stateFiles ?? []) {
    const entry = hostStateFileEntry(stateFile, (name) => bundleFiles.includes(name), logger);
    if (entry === null) continue;
    addTextEntry({
      zipfile,
      name: entry,
      content: stateFile.content,
      redact,
      revealDocNames: true,
      bundleFiles,
      redactions,
    });
  }

  const sysinfoJson = JSON.stringify(sysinfo, null, 2);
  zipfile.addBuffer(Buffer.from(sysinfoJson, 'utf8'), 'sysinfo.json');
  bundleFiles.push('sysinfo.json');

  const manifest: BundleManifest = {
    generatedAt: new Date().toISOString(),
    disciplineVersion: '1.0.0',
    projectSlug: brainSlug,
    logSelection: selectedLogSelection,
    files: bundleFiles,
    redactions,
    sysinfo: sysinfo as Record<string, import('@inkeep/openknowledge-core').Loggable>,
  };
  zipfile.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), 'MANIFEST.json');

  const totalRedacted = redactions.reduce((sum, r) => sum + r.lineCount, 0);

  const readme = renderBugReportReadme({
    generatedAt: manifest.generatedAt,
    brainSlug,
    logSelection: selectedLogSelection,
    hasBrain: Boolean(opts.brainDir),
    versionLine: `Discipline version: ${manifest.disciplineVersion}`,
    manifestName: 'MANIFEST.json',
    files: bundleFiles,
    userLogFiles: logFiles,
    shipItLogFiles: shipItFiles,
    bugReportLedgerFiles: opts.bugReportLedgerFiles ?? [],
    diagnosticReportFiles,
    osTerminationEvidence: opts.osTerminationEvidence,
    revealDocNames,
    redact,
    redactions,
  });
  zipfile.addBuffer(Buffer.from(readme, 'utf8'), 'README.md');

  zipfile.end();
  const output = createWriteStream(outputPath);
  zipfile.outputStream.pipe(output);
  await new Promise<void>((resolvePromise, reject) => {
    output.on('close', resolvePromise);
    output.on('error', reject);
  });

  logger?.info(
    { bundlePath: outputPath, fileCount: bundleFiles.length, redactionCount: totalRedacted },
    'bundle written',
  );

  return {
    zipPath: outputPath,
    summary: {
      projectSlug: brainSlug,
      logSelection: selectedLogSelection,
      files: bundleFiles,
      redactions,
      redactedLineCount: totalRedacted,
      generatedAt: manifest.generatedAt,
    },
  };
}
