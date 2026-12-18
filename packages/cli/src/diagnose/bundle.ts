import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { arch as osArch, platform as osPlatform, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { BundleRedaction as SecretScrubEntry } from '@inkeep/openknowledge-core';
import {
  ACP_LAUNCH_FAILURE_LOG,
  BRAIN_DIAGNOSTIC_FILES,
  OPENKNOWLEDGE_DIR,
  openKnowledgeUserHomeDisplayPath,
  REPORT_SIDECAR_BUNDLE_DIR,
  SERVER_CRASH_LOG,
  SERVER_EXIT_LOG,
  SPAWN_ERROR_LOG,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import type { CloudRelease } from '@inkeep/openknowledge-core/cloud-constants';
import { otlpPushEnabled } from '@inkeep/openknowledge-core/constants/product';
import { createLocalApiClient, type LocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { BRAIN_ID_HEADER, classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import {
  BRAIN_LOGS_FOLDER,
  brainSpawnErrorLogPath,
  earlierProjectLogsPath,
} from '@inkeep/openknowledge-core/server';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import {
  assessLockHolder,
  gitExecutable,
  isValidLockPid,
  logsCurrentPath,
  logsPreviousPath,
  lossCaptureCurrentPath,
  lossCapturePreviousPath,
  spansCurrentPath,
  spansPreviousPath,
  toProcessLockMetadata,
  verdictHoldsLock,
  withHiddenWindowsConsole,
} from '@inkeep/openknowledge-server/cli-support';
import { ZipFile } from 'yazl';
import {
  type BundleExtraFile,
  type BundleLogger,
  type BundleStateFile,
  hostStateFileEntry,
  scrubbedExtraAudit,
} from '../commands/bug-report-bundle.ts';
import { redactContent } from '../commands/bug-report-redact.ts';
import { PACKAGE_VERSION } from '../constants.ts';
import { defaultReadLanguage, type LanguageMetadata } from '../report-language.ts';
import {
  contentDirPattern,
  isRotatedLogPath,
  mentionsContentDir,
  redactStagedBundle,
} from './bundle-redact.ts';
import {
  type DiagnosticReportCollection,
  prepareDiagnosticReportText,
  renderDiagnosticReportsStatus,
} from './diagnostic-reports.ts';
import {
  OS_TERMINATION_EVIDENCE_PATH,
  type OsTerminationEvidence,
  renderOsTerminationEvidence,
} from './os-termination-evidence.ts';

type BundleSchemaVersion = 2;

export interface DesktopMetadata {
  electronVersion: string;
  packaged: boolean;
  channel: string;
  buildSha?: string | null;
  cloudRelease?: CloudRelease | null;
}

interface BundleFileEntry {
  path: string;
  bytes: number;
  lines: number;
}

interface BundleSecretScrub {
  redactions: SecretScrubEntry[];
  redactedLineCount: number;
}

interface BundleRedaction {
  applied: boolean;
  secretScrub?: BundleSecretScrub;
}

type BundleServerStatus = 'running' | 'not-running';

interface BundleManifest {
  schemaVersion: BundleSchemaVersion;
  createdAt: string;
  ok: {
    version: string;
    nodeVersion: string;
    platform: string;
    arch: string;
  };
  host: {
    desktop: DesktopMetadata | null;
    language: LanguageMetadata | null;
  };
  contentDir: {
    pathSha256: string;
    absolutePath: string;
  };
  telemetry: {
    localSink: {
      enabled: boolean;
      directory: string;
    };
    otlpPushEnabled: boolean;
  };
  redaction: BundleRedaction;
  serverStatus: BundleServerStatus;
  files: BundleFileEntry[];
}

export interface CollectBundleOpts {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  contentDir: string;
  brainDir?: string;
  processDir?: string;
  redact?: boolean;
  scrubSecrets?: boolean;
  note?: string;
  extraFiles?: BundleExtraFile[];
  stateFiles?: readonly BundleStateFile[];
  userLogFiles?: string[];
  userStateFiles?: string[];
  diagnosticReports?: DiagnosticReportCollection;
  osTerminationEvidence?: OsTerminationEvidence;
  deps?: CollectBundleDeps;
}

type LocalMetricRead =
  | { readonly kind: 'read'; readonly body: string }
  | { readonly kind: 'route-missing' }
  | { readonly kind: 'refused'; readonly status: number; readonly code: string }
  | { readonly kind: 'timed-out' }
  | { readonly kind: 'unreadable'; readonly status: number | undefined }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'failed'; readonly error: string };

export interface CollectBundleDeps {
  fetchAgentPresence?: (port: number, brainId?: string) => Promise<LocalMetricRead>;
  fetchAgentEffects?: (port: number, brainId?: string) => Promise<LocalMetricRead>;
  fetchWatcherRecent?: (port: number, brainId?: string) => Promise<LocalMetricRead>;
  readShadowHead?: (contentDir: string) => string | null;
  readCheckpointRefs?: (contentDir: string) => string | null;
  now?: () => Date;
  okVersion?: () => string;
  readDesktopEnv?: () => DesktopMetadata | null;
  readLanguage?: () => LanguageMetadata;
  readRuntime?: () => { nodeVersion: string; platform: string; arch: string };
  isOtlpPushEnabled?: () => boolean;
  logger?: BundleLogger;
}

interface BundleSummary {
  totalBytes: number;
  fileCount: number;
  documentPathCount: number;
  stagedDiagnosticReports: number;
  contentDirVisible: boolean;
  redacted: boolean;
}

export interface CollectedBundle {
  stagingDir: string;
  manifest: BundleManifest;
  summary: BundleSummary;
  cleanup: () => void;
}

export interface WriteBundleOpts {
  collected: CollectedBundle;
  outputPath: string;
  readme?: string;
}

const TELEMETRY_REL = [OPENKNOWLEDGE_DIR, 'local', 'telemetry'] as const;
const LOGS_REL = [OPENKNOWLEDGE_DIR, 'local', 'logs'] as const;
const SPANS_CURRENT = BRAIN_DIAGNOSTIC_FILES.spansCurrent;
const SPANS_PREVIOUS = BRAIN_DIAGNOSTIC_FILES.spansPrevious;
const LOGS_CURRENT = BRAIN_DIAGNOSTIC_FILES.logsCurrent;
const LOGS_PREVIOUS = BRAIN_DIAGNOSTIC_FILES.logsPrevious;
const LOSS_CURRENT = BRAIN_DIAGNOSTIC_FILES.lossCurrent;
const LOSS_PREVIOUS = BRAIN_DIAGNOSTIC_FILES.lossPrevious;

const AGENT_PRESENCE_TIMEOUT_MS = 1000;
const SHADOW_GIT_LOG_LIMIT = 50;
const CHECKPOINT_REF_LIMIT = 50;

async function localServerMetric(
  port: number,
  brainId: string | undefined,
  read: (api: LocalApiClient) => Promise<unknown>,
): Promise<LocalMetricRead> {
  try {
    const api = createLocalApiClient({
      validation: 'except-outputs',
      origin: `http://127.0.0.1:${port}`,
      ...(brainId !== undefined && { headers: { [BRAIN_ID_HEADER]: brainId } }),
      timeoutMs: AGENT_PRESENCE_TIMEOUT_MS,
    });
    return { kind: 'read', body: JSON.stringify(await read(api)) };
  } catch (error) {
    return failedMetricRead(error);
  }
}

function failedMetricRead(error: unknown): LocalMetricRead {
  const failure = classifyPublicApiError(error);
  switch (failure.source) {
    case 'api':
      return failure.status === 404 && !failure.defined
        ? { kind: 'route-missing' }
        : { kind: 'refused', status: failure.status, code: failure.code };
    case 'gateway':
    case 'response':
      return { kind: 'unreadable', status: failure.status };
    case 'transport':
      if (failure.kind === 'network') return { kind: 'unreachable' };
      if (failure.kind === 'timeout') return { kind: 'timed-out' };
      return { kind: 'failed', error: failure.kind };
    case 'client':
    case 'unknown':
      return { kind: 'failed', error: error instanceof Error ? error.name : typeof error };
  }
}

function skippedMetric(name: string, port: number, result: LocalMetricRead): string | null {
  switch (result.kind) {
    case 'read':
      return null;
    case 'route-missing':
      return `skipped ${name}: :${port} answered 404, so the server may be a different version`;
    case 'refused':
      return `skipped ${name}: :${port} answered ${result.status} ${result.code}`;
    case 'timed-out':
      return `skipped ${name}: :${port} did not answer within ${AGENT_PRESENCE_TIMEOUT_MS} ms`;
    case 'unreadable':
      return `skipped ${name}: :${port} answered${result.status === undefined ? '' : ` ${result.status}`} with a body the CLI could not read`;
    case 'unreachable':
      return `skipped ${name}: :${port} unreachable`;
    case 'failed':
      return `skipped ${name}: the CLI failed before reading it (${result.error})`;
  }
}

const defaultFetchAgentPresence = (port: number, brainId?: string) =>
  localServerMetric(port, brainId, (api) => api.metrics.agentPresence.get());
const defaultFetchAgentEffects = (port: number, brainId?: string) =>
  localServerMetric(port, brainId, (api) => api.metrics.agentEffects.get());
const defaultFetchWatcherRecent = (port: number, brainId?: string) =>
  localServerMetric(port, brainId, (api) => api.metrics.watcherDecisions.get());
function watcherRecentToJsonl(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const decisions = (parsed as { decisions?: unknown }).decisions;
    if (!Array.isArray(decisions)) return null;
    if (decisions.length === 0) return '';
    return `${decisions.map((decision) => JSON.stringify(decision)).join('\n')}\n`;
  } catch {
    return null;
  }
}

function defaultReadShadowHead(contentDir: string): string | null {
  const shadowDir = join(contentDir, '.git', 'ok');
  if (!existsSync(shadowDir)) return null;
  const result = spawnSync(
    gitExecutable(),
    ['-C', shadowDir, 'log', '--oneline', `-${SHADOW_GIT_LOG_LIMIT}`],
    withHiddenWindowsConsole({ encoding: 'utf-8', timeout: 2000 }),
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? '';
}

export const CHECKPOINT_REF_GIT_FORMAT =
  '%(refname)%09%(creatordate:iso-strict)%09%(contents:subject)';

function defaultReadCheckpointRefs(contentDir: string): string | null {
  const shadowDir = join(contentDir, '.git', 'ok');
  if (!existsSync(shadowDir)) return null;
  const result = spawnSync(
    gitExecutable(),
    [
      '-C',
      shadowDir,
      'for-each-ref',
      '--sort=-creatordate',
      `--count=${CHECKPOINT_REF_LIMIT}`,
      `--format=${CHECKPOINT_REF_GIT_FORMAT}`,
      'refs/checkpoints/',
    ],
    withHiddenWindowsConsole({ encoding: 'utf-8', timeout: 2000 }),
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? '';
}

export function defaultReadDesktopEnv(): DesktopMetadata | null {
  const electronVersion = process.env.OK_DESKTOP_VERSION;
  const packagedRaw = process.env.OK_DESKTOP_PACKAGED;
  const channel = process.env.OK_DESKTOP_CHANNEL;
  if (electronVersion === undefined || packagedRaw === undefined || channel === undefined) {
    return null;
  }
  return {
    electronVersion,
    packaged: packagedRaw === '1' || packagedRaw.toLowerCase() === 'true',
    channel,
  };
}

function defaultReadRuntime(): { nodeVersion: string; platform: string; arch: string } {
  return {
    nodeVersion: process.version,
    platform: osPlatform(),
    arch: osArch(),
  };
}

function defaultIsOtlpPushEnabled(): boolean {
  return otlpPushEnabled(process.env);
}

function hashContentDirPath(absolutePath: string): string {
  return createHash('sha256').update(absolutePath).digest('hex');
}

function countLines(filePath: string): number {
  const buf = readFileSync(filePath);
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

const DOC_NAME_MARKERS = ['"doc.name"', '"docName"', '"documentPath"'] as const;

function countPathOccurrences(filePath: string): number {
  const content = readFileSync(filePath, 'utf-8');
  let count = 0;
  for (const marker of DOC_NAME_MARKERS) {
    let idx = content.indexOf(marker);
    while (idx !== -1) {
      count++;
      idx = content.indexOf(marker, idx + marker.length);
    }
  }
  return count;
}

function stageFileIfPresent(srcPath: string, destPath: string): boolean {
  if (!existsSync(srcPath)) return false;
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    if (srcPath.endsWith('.ips')) {
      writeFileSync(destPath, prepareDiagnosticReportText(readFileSync(srcPath, 'utf-8')));
    } else {
      cpSync(srcPath, destPath);
    }
    return true;
  } catch {
    return false;
  }
}

interface DiagnosticSources {
  readonly current: string;
  readonly earlier: string;
  readonly legacy?: string;
}

function stageDiagnosticFile(
  { current, earlier, legacy }: DiagnosticSources,
  stagingDir: string,
  entryPath: string,
): void {
  const hasCurrent = existsSync(current);
  const hasEarlier = existsSync(earlier);
  stageFileIfPresent(current, join(stagingDir, entryPath));
  stageFileIfPresent(
    earlier,
    hasCurrent ? join(stagingDir, 'earlier', entryPath) : join(stagingDir, entryPath),
  );
  if (legacy !== undefined)
    stageFileIfPresent(
      legacy,
      hasCurrent || hasEarlier
        ? join(stagingDir, 'legacy', entryPath)
        : join(stagingDir, entryPath),
    );
}

function walkStagedFiles(stagingDir: string): string[] {
  const results: string[] = [];
  const recurse = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        recurse(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  };
  recurse(stagingDir);
  return results.sort();
}

const LINE_COUNTED_EXTENSIONS = new Set(['.jsonl']);

function shouldCountLines(relPath: string): boolean {
  const lastDot = relPath.lastIndexOf('.');
  if (lastDot === -1) return false;
  return LINE_COUNTED_EXTENSIONS.has(relPath.slice(lastDot));
}

export const SECRET_SCRUB_EXTENSIONS = new Set([
  '.jsonl',
  '.json',
  '.txt',
  '.log',
  '.lock',
  '.yaml',
  '.yml',
  '.ips',
]);

function isSecretScrubbable(relPath: string): boolean {
  if (isRotatedLogPath(relPath)) return true;
  const lastDot = relPath.lastIndexOf('.');
  if (lastDot === -1) return false;
  return SECRET_SCRUB_EXTENSIONS.has(relPath.slice(lastDot));
}

function scrubStagedSecrets(stagingDir: string): BundleSecretScrub {
  const redactions: SecretScrubEntry[] = [];
  for (const absPath of walkStagedFiles(stagingDir)) {
    const relPath = relativeZipPath(stagingDir, absPath);
    if (!isSecretScrubbable(relPath)) continue;
    const { redacted, patterns, lineCount } = redactContent(readFileSync(absPath, 'utf-8'));
    if (patterns.length === 0) continue;
    writeFileSync(absPath, redacted);
    redactions.push({ file: relPath, lineCount, patterns });
  }
  return {
    redactions,
    redactedLineCount: redactions.reduce((sum, r) => sum + r.lineCount, 0),
  };
}

function relativeZipPath(stagingDir: string, absPath: string): string {
  return relative(stagingDir, absPath).split(sep).join('/');
}

export async function collectBundle(opts: CollectBundleOpts): Promise<CollectedBundle> {
  const contentDir = resolve(opts.contentDir);
  const brainDir = resolve(opts.brainDir ?? opts.contentDir);
  const deps = opts.deps ?? {};
  const fetchAgentPresence = deps.fetchAgentPresence ?? defaultFetchAgentPresence;
  const fetchAgentEffects = deps.fetchAgentEffects ?? defaultFetchAgentEffects;
  const fetchWatcherRecent = deps.fetchWatcherRecent ?? defaultFetchWatcherRecent;
  const readShadowHead = deps.readShadowHead ?? defaultReadShadowHead;
  const readCheckpointRefs = deps.readCheckpointRefs ?? defaultReadCheckpointRefs;
  const now = deps.now ?? (() => new Date());
  const okVersion = deps.okVersion ?? (() => PACKAGE_VERSION);
  const readDesktopEnv = deps.readDesktopEnv ?? defaultReadDesktopEnv;
  const readLanguage = deps.readLanguage ?? defaultReadLanguage;
  const readRuntime = deps.readRuntime ?? defaultReadRuntime;
  const isOtlpPushEnabled = deps.isOtlpPushEnabled ?? defaultIsOtlpPushEnabled;

  const stagingDir = mkdtempSync(join(tmpdir(), 'ok-bundle-'));
  try {
    mkdirSync(join(stagingDir, 'telemetry'), { recursive: true });
    mkdirSync(join(stagingDir, 'logs'), { recursive: true });
    mkdirSync(join(stagingDir, 'state'), { recursive: true });

    stageDiagnosticFile(
      {
        current: spansCurrentPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, SPANS_CURRENT),
        legacy: join(brainDir, ...TELEMETRY_REL, SPANS_CURRENT),
      },
      stagingDir,
      join('telemetry', SPANS_CURRENT),
    );
    stageDiagnosticFile(
      {
        current: spansPreviousPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, SPANS_PREVIOUS),
        legacy: join(brainDir, ...TELEMETRY_REL, SPANS_PREVIOUS),
      },
      stagingDir,
      join('telemetry', SPANS_PREVIOUS),
    );
    stageDiagnosticFile(
      {
        current: logsCurrentPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, LOGS_CURRENT),
        legacy: join(brainDir, ...LOGS_REL, LOGS_CURRENT),
      },
      stagingDir,
      join('logs', LOGS_CURRENT),
    );
    stageDiagnosticFile(
      {
        current: logsPreviousPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, LOGS_PREVIOUS),
        legacy: join(brainDir, ...LOGS_REL, LOGS_PREVIOUS),
      },
      stagingDir,
      join('logs', LOGS_PREVIOUS),
    );
    for (const userLogPath of opts.userLogFiles ?? []) {
      stageFileIfPresent(userLogPath, join(stagingDir, 'logs', basename(userLogPath)));
    }
    for (const userStatePath of opts.userStateFiles ?? []) {
      stageFileIfPresent(
        userStatePath,
        join(stagingDir, REPORT_SIDECAR_BUNDLE_DIR, basename(userStatePath)),
      );
    }
    let stagedDiagnosticReports = 0;
    for (const reportPath of opts.diagnosticReports?.files ?? []) {
      if (
        stageFileIfPresent(reportPath, join(stagingDir, 'diagnostic-reports', basename(reportPath)))
      ) {
        stagedDiagnosticReports += 1;
      }
    }

    const lockDir = join(brainStateRoot(brainDir), OPENKNOWLEDGE_DIR, 'local');
    const lockPath = join(lockDir, 'server.lock');
    let serverStatus: BundleServerStatus = 'not-running';
    let serverStatusReason = 'no server.lock';
    let lockPort: number | null = null;
    let brainId: string | undefined;
    const skippedMetrics: string[] = [];

    if (existsSync(lockPath)) {
      stageFileIfPresent(lockPath, join(stagingDir, 'state', 'server.lock'));
      try {
        const lockContent = readFileSync(lockPath, 'utf-8');
        const lock = JSON.parse(lockContent) as { pid?: unknown; port?: number; brainId?: string };
        if (
          isValidLockPid(lock.pid) &&
          !verdictHoldsLock(
            assessLockHolder(toProcessLockMetadata({ ...lock, pid: lock.pid })).verdict,
          )
        ) {
          serverStatusReason = 'the server lock holder has exited';
        } else if (typeof lock.port === 'number') {
          lockPort = lock.port;
          brainId = lock.brainId;
        } else {
          serverStatusReason = 'lock present but no port';
        }
      } catch {
        serverStatusReason = 'lock present but unparseable';
      }
    }

    if (lockPort !== null) {
      const presence = await fetchAgentPresence(lockPort, brainId);
      if (presence.kind === 'unreachable') {
        serverStatusReason = `agent-presence endpoint at :${lockPort} unreachable`;
      } else {
        serverStatus = 'running';
        serverStatusReason = '';
      }
      if (presence.kind === 'read') {
        writeFileSync(join(stagingDir, 'state', 'agent-presence.json'), presence.body);
      }
      const agentEffects = await fetchAgentEffects(lockPort, brainId);
      if (agentEffects.kind === 'read') {
        writeFileSync(join(stagingDir, 'state', 'agent-effects.json'), agentEffects.body);
      }
      const watcherRecent = await fetchWatcherRecent(lockPort, brainId);
      const watcherJsonl =
        watcherRecent.kind === 'read' ? watcherRecentToJsonl(watcherRecent.body) : null;
      if (watcherJsonl !== null) {
        writeFileSync(join(stagingDir, 'state', 'watcher-recent.jsonl'), watcherJsonl);
      }
      for (const [name, result] of [
        ['agent-presence', presence],
        ['agent-effects', agentEffects],
        ['watcher-recent', watcherRecent],
      ] as const) {
        const skipped = skippedMetric(name, lockPort, result);
        if (skipped !== null) skippedMetrics.push(skipped);
      }
      if (watcherRecent.kind === 'read' && watcherJsonl === null) {
        skippedMetrics.push(
          `skipped watcher-recent: :${lockPort} answered, but not with a list of decisions`,
        );
      }
    }

    const shadowHead = readShadowHead(contentDir);
    if (shadowHead !== null) {
      writeFileSync(join(stagingDir, 'state', 'shadow-head.txt'), shadowHead);
    }

    const checkpointRefs = readCheckpointRefs(contentDir);
    if (checkpointRefs !== null) {
      writeFileSync(join(stagingDir, 'state', 'checkpoint-refs.txt'), checkpointRefs);
    }

    stageDiagnosticFile(
      {
        current: lossCaptureCurrentPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, LOSS_CURRENT),
      },
      stagingDir,
      join('state', LOSS_CURRENT),
    );
    stageDiagnosticFile(
      {
        current: lossCapturePreviousPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, LOSS_PREVIOUS),
      },
      stagingDir,
      join('state', LOSS_PREVIOUS),
    );

    stageDiagnosticFile(
      {
        current: brainSpawnErrorLogPath(brainDir),
        earlier: earlierProjectLogsPath(brainDir, SPAWN_ERROR_LOG),
        legacy: join(brainDir, OPENKNOWLEDGE_DIR, 'local', SPAWN_ERROR_LOG),
      },
      stagingDir,
      'state/last-spawn-error.log',
    );

    stageFileIfPresent(join(lockDir, SERVER_EXIT_LOG), join(stagingDir, 'state', SERVER_EXIT_LOG));

    stageFileIfPresent(
      join(lockDir, SERVER_CRASH_LOG),
      join(stagingDir, 'state', SERVER_CRASH_LOG),
    );

    stageFileIfPresent(
      join(lockDir, ACP_LAUNCH_FAILURE_LOG),
      join(stagingDir, 'state', ACP_LAUNCH_FAILURE_LOG),
    );

    const runtime = readRuntime();
    const desktop = readDesktopEnv();
    const language = readLanguage();
    const runtimeJson = {
      ok: {
        version: okVersion(),
        nodeVersion: runtime.nodeVersion,
        platform: runtime.platform,
        arch: runtime.arch,
      },
      host: { desktop, language },
    };
    writeFileSync(
      join(stagingDir, 'state', 'runtime.json'),
      `${JSON.stringify(runtimeJson, null, 2)}\n`,
    );

    const statusBody =
      serverStatus === 'running'
        ? ['running', ...skippedMetrics].map((line) => `${line}\n`).join('')
        : `not-running (${serverStatusReason})\n`;
    writeFileSync(join(stagingDir, 'state', 'server-status.txt'), statusBody);

    const diagnosticReportsStatus =
      opts.diagnosticReports === undefined
        ? 'not-collected (no collection attempted)'
        : renderDiagnosticReportsStatus(opts.diagnosticReports, stagedDiagnosticReports);
    writeFileSync(
      join(stagingDir, 'state', 'diagnostic-reports-status.txt'),
      `${diagnosticReportsStatus}\n`,
    );
    writeFileSync(
      join(stagingDir, OS_TERMINATION_EVIDENCE_PATH),
      renderOsTerminationEvidence(opts.osTerminationEvidence),
    );
    for (const stateFile of opts.stateFiles ?? []) {
      const entry = hostStateFileEntry(
        stateFile,
        (name) => existsSync(join(stagingDir, name)),
        opts.deps?.logger,
      );
      if (entry !== null) writeFileSync(join(stagingDir, entry), stateFile.content);
    }

    if (opts.processDir && existsSync(opts.processDir)) {
      const processDest = join(stagingDir, 'process');
      mkdirSync(processDest, { recursive: true });
      cpSync(opts.processDir, processDest, { recursive: true });
    }

    const redactApplied = opts.redact === true;
    if (redactApplied) {
      redactStagedBundle({ stagingDir, contentDir });
      redactStagedBundle({ stagingDir: join(stagingDir, 'legacy'), contentDir });
      redactStagedBundle({ stagingDir: join(stagingDir, 'earlier'), contentDir });
    }

    if (opts.note) {
      writeFileSync(join(stagingDir, 'note.txt'), opts.note);
    }

    let secretScrub: BundleSecretScrub | null = null;
    if (opts.scrubSecrets === true) {
      secretScrub = scrubStagedSecrets(stagingDir);
    }

    for (const extra of opts.extraFiles ?? []) {
      const zipName = extra.zipName ?? basename(extra.sourcePath);
      const staged = stageFileIfPresent(extra.sourcePath, join(stagingDir, 'extra', zipName));
      if (!staged) {
        deps.logger?.warn(
          { sourcePath: extra.sourcePath },
          'extra file missing; omitted from bundle',
        );
        continue;
      }
      const audit = scrubbedExtraAudit(extra, `extra/${zipName}`);
      if (audit !== null) {
        secretScrub ??= { redactions: [], redactedLineCount: 0 };
        secretScrub.redactions.push(audit);
        secretScrub.redactedLineCount += audit.lineCount;
      }
    }

    const stagedFiles = walkStagedFiles(stagingDir);
    const files: BundleFileEntry[] = [];
    let totalBytes = 0;
    let documentPathCount = 0;
    for (const absPath of stagedFiles) {
      const relPath = relativeZipPath(stagingDir, absPath);
      const bytes = statSync(absPath).size;
      const lines = shouldCountLines(relPath) ? countLines(absPath) : 0;
      files.push({ path: relPath, bytes, lines });
      totalBytes += bytes;
      const diagnosticPath = relPath.replace(/^(?:legacy|earlier)\//, '');
      if (diagnosticPath.startsWith('telemetry/') || diagnosticPath.startsWith('logs/')) {
        documentPathCount += countPathOccurrences(absPath);
      }
    }

    const redaction: BundleRedaction = { applied: redactApplied };
    if (secretScrub !== null) {
      redaction.secretScrub = secretScrub;
    }

    const manifest: BundleManifest = {
      schemaVersion: 2,
      createdAt: now().toISOString(),
      ok: {
        version: okVersion(),
        nodeVersion: runtime.nodeVersion,
        platform: runtime.platform,
        arch: runtime.arch,
      },
      host: { desktop, language },
      contentDir: {
        pathSha256: hashContentDirPath(contentDir),
        absolutePath: redactApplied ? '<CONTENT_DIR>' : contentDir,
      },
      telemetry: {
        localSink: {
          enabled: opts.diagnosticsRecord,
          directory: openKnowledgeUserHomeDisplayPath('logs', BRAIN_LOGS_FOLDER),
        },
        otlpPushEnabled: isOtlpPushEnabled(),
      },
      redaction,
      serverStatus,
      files,
    };

    writeFileSync(join(stagingDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    const pattern = contentDirPattern(contentDir);
    const contentDirVisible = stagedFiles.some((absPath) => {
      try {
        return mentionsContentDir(readFileSync(absPath, 'utf-8'), pattern);
      } catch {
        return false;
      }
    });

    const summary: BundleSummary = {
      stagedDiagnosticReports,
      totalBytes,
      fileCount: files.length,
      documentPathCount,
      contentDirVisible,
      redacted: redactApplied,
    };

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      rmSync(stagingDir, { recursive: true, force: true });
    };

    return { stagingDir, manifest, summary, cleanup };
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

export async function writeBundle(opts: WriteBundleOpts): Promise<string> {
  const { collected, outputPath } = opts;
  const parent = dirname(outputPath);
  if (!existsSync(parent)) {
    throw new Error(
      `openknowledge diagnose bundle: parent directory does not exist: ${parent}. ` +
        'Create it or pass --out with an existing parent.',
    );
  }

  const zipfile = new ZipFile();
  const absStagedFiles = walkStagedFiles(collected.stagingDir);
  for (const absPath of absStagedFiles) {
    const relPath = relativeZipPath(collected.stagingDir, absPath);
    zipfile.addFile(absPath, relPath);
  }
  if (opts.readme !== undefined) zipfile.addBuffer(Buffer.from(opts.readme, 'utf8'), 'README.md');
  zipfile.end();

  const writer = createWriteStream(outputPath);
  zipfile.outputStream.pipe(writer);
  await new Promise<void>((resolveWait, rejectWait) => {
    writer.on('close', resolveWait);
    writer.on('error', rejectWait);
    zipfile.outputStream.on('error', rejectWait);
  });

  return outputPath;
}
