import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { okBugReportsDir } from '@inkeep/openknowledge';
import type {
  CloudFolderUnsafeLocation,
  TrashItemRefusalReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { userGlobalSkillRoots } from '@inkeep/openknowledge-core/skills-catalog';
import {
  createOsProbe,
  type ExecFileLike,
  type FolderLocationProbes,
  INSTALLED_AGENTS_SCHEMES,
  type InstalledAgentScheme,
  unsafeFolderLocation,
} from '@inkeep/openknowledge-server';
import { z } from 'zod';
import type { HandoffStatsLine } from '../shared/ipc-channels.ts';
import type { EditorPresenceProbes } from './integrations-settings.ts';
import { isPathWithinBrain, validateSpawnPath } from './path-containment.ts';

export { isPathWithinBrain, validateSpawnPath };

const DEFAULT_PROBE_TIMEOUT_MS = 2000;

const appInfoSchema = z.object({ name: z.string(), path: z.string() }).nullable();
const execFileAsync = promisify(execFile);

const macProtocolLookup = `ObjC.import('AppKit');
function run(argv) {
  const url = $.NSURL.URLWithString(argv[0]);
  const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);
  if (app.isNil()) return JSON.stringify(null);
  const path = app.path;
  return JSON.stringify({
    path: ObjC.unwrap(path),
    name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(path)),
  });
}`;

export async function getMacApplicationInfoForProtocol(url: string, signal: AbortSignal) {
  const { stdout } = await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', macProtocolLookup, url],
    { signal, windowsHide: true },
  );
  return appInfoSchema.parse(JSON.parse(stdout));
}

interface DetectProtocolDeps {
  platform: NodeJS.Platform;
  getApplicationInfoForProtocol: (
    url: string,
    signal: AbortSignal,
  ) => Promise<z.infer<typeof appInfoSchema>>;
  runMacOsProbe?: (scheme: InstalledAgentScheme) => Promise<boolean>;
  runWindowsProbe?: (scheme: InstalledAgentScheme) => Promise<boolean>;
  runXdgMime?: (scheme: string, timeoutMs: number) => Promise<{ stdout: string; code: number }>;
  timeoutMs?: number;
}

const macOsProbeReal: (scheme: InstalledAgentScheme) => Promise<boolean> = createOsProbe(
  'darwin',
  execFile as ExecFileLike,
);

const windowsProbeReal: (scheme: InstalledAgentScheme) => Promise<boolean> = createOsProbe(
  'win32',
  execFile as ExecFileLike,
);

function isInstalledAgentScheme(scheme: string): scheme is InstalledAgentScheme {
  return (INSTALLED_AGENTS_SCHEMES as readonly string[]).includes(scheme);
}

function xdgMimeReal(scheme: string, timeoutMs: number): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      'xdg-mime',
      ['query', 'default', `x-scheme-handler/${scheme}`],
      { timeout: timeoutMs, encoding: 'utf-8', windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({ stdout: '', code: typeof err.code === 'number' ? err.code : 1 });
          return;
        }
        resolve({ stdout, code: 0 });
      },
    );
  });
}

type ProtocolDetection = { installed: boolean; displayName?: string };
type ProtocolLookupResult = ProtocolDetection | 'timed-out';

const pendingMacDetections = new Map<string, Promise<ProtocolLookupResult>>();

export async function detectProtocol(
  deps: DetectProtocolDeps,
  scheme: string,
): Promise<ProtocolDetection> {
  const result = await lookupProtocol(deps, scheme);
  return result === 'timed-out' ? { installed: false } : result;
}

async function lookupProtocol(
  deps: DetectProtocolDeps,
  scheme: string,
): Promise<ProtocolLookupResult> {
  if (deps.platform !== 'darwin') return detectProtocolOnce(deps, scheme);

  const pending = pendingMacDetections.get(scheme);
  if (pending) return pending;

  const detection = detectProtocolOnce(deps, scheme).finally(() => {
    pendingMacDetections.delete(scheme);
  });
  pendingMacDetections.set(scheme, detection);
  return detection;
}

async function detectProtocolOnce(
  deps: DetectProtocolDeps,
  scheme: string,
): Promise<ProtocolLookupResult> {
  if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
    return { installed: false };
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  if (deps.platform === 'darwin' || deps.platform === 'win32') {
    const controller = new AbortController();
    const deadline = Promise.withResolvers<null>();
    const lookup = () => deps.getApplicationInfoForProtocol(`${scheme}://`, controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const windowsLookup = deps.platform === 'win32' ? lookup() : undefined;
      timer = setTimeout(() => {
        deadline.resolve(null);
        controller.abort();
      }, timeoutMs);
      const info = await Promise.race([deadline.promise, windowsLookup ?? lookup()]);
      if (info?.name && info.path) {
        return { installed: true, displayName: info.name };
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
    if (isInstalledAgentScheme(scheme)) {
      const probe =
        deps.platform === 'darwin'
          ? (deps.runMacOsProbe ?? macOsProbeReal)
          : (deps.runWindowsProbe ?? windowsProbeReal);
      try {
        if (await probe(scheme)) return { installed: true };
      } catch {}
    }
    if (deps.platform === 'darwin' && controller.signal.aborted) return 'timed-out';
    return { installed: false };
  }

  const runner = deps.runXdgMime ?? xdgMimeReal;
  try {
    const { stdout } = await runner(scheme, timeoutMs);
    const trimmed = stdout.trim();
    if (!trimmed) return { installed: false };
    return { installed: true };
  } catch {
    return { installed: false };
  }
}

const EDITOR_PRESENCE_TTL_MS = 60_000;

export function createEditorPresenceProbe(
  deps: DetectProtocolDeps,
  resolveTerminalCliInstalledMap: () => Promise<EditorPresenceProbes['cliOnPath']>,
  getPinnedSchemes: () => ReadonlySet<string> | null,
  copilotHomePresent: () => boolean,
) {
  let editorPresenceCache: { at: number; value: Promise<EditorPresenceProbes> } | null = null;

  function probeEditorPresence(): Promise<EditorPresenceProbes> {
    const now = Date.now();
    if (editorPresenceCache && now - editorPresenceCache.at < EDITOR_PRESENCE_TTL_MS) {
      return editorPresenceCache.value;
    }
    const invalidate = () => {
      if (editorPresenceCache?.value === value) editorPresenceCache = null;
    };
    const value = probeEditorPresenceUncached(invalidate).catch((err) => {
      invalidate();
      throw err;
    });
    editorPresenceCache = { at: now, value };
    return value;
  }

  async function probeEditorPresenceUncached(
    invalidate: () => void,
  ): Promise<EditorPresenceProbes> {
    const pinnedSchemes = getPinnedSchemes();
    const copilotHome = copilotHomePresent();
    const [cliOnPath, ...schemes] = await Promise.all([
      resolveTerminalCliInstalledMap().catch(() => ({})),
      ...(['claude', 'codex', 'cursor', 'lmstudio', 'vscode'] as const).map((scheme) =>
        scheme === 'vscode' && !copilotHome
          ? Promise.resolve(false)
          : pinnedSchemes !== null
            ? Promise.resolve(pinnedSchemes.has(scheme))
            : lookupProtocol(deps, scheme)
                .then((result) => (result === 'timed-out' ? undefined : result.installed))
                .catch(() => false),
      ),
    ]);
    if (schemes.includes(undefined)) invalidate();
    return {
      cliOnPath,
      schemeHandler: {
        'claude-code': schemes[0] ?? false,
        codex: schemes[1] ?? false,
        cursor: schemes[2] ?? false,
        'lm-studio': schemes[3] ?? false,
        copilot: schemes[4] ?? false,
      },
    };
  }

  return probeEditorPresence;
}

type ShowItemInFolderOutcome =
  | { ok: true }
  | { ok: false; reason: 'invalid-format' | 'no-project-bound' | 'out-of-project' };

export function revealAllowedRoots(): string[] {
  return [okBugReportsDir(), ...userGlobalSkillRoots()];
}

interface ShowItemInFolderDeps {
  readonly platform: NodeJS.Platform;
  readonly projectPath: string | undefined;
  readonly allowedRoots?: readonly string[];
  readonly showItemInFolder: (path: string) => void;
}

export function showItemInFolder(
  deps: ShowItemInFolderDeps,
  path: string,
): ShowItemInFolderOutcome {
  if (!validateSpawnPath(path, deps.platform)) {
    return { ok: false, reason: 'invalid-format' };
  }
  const withinAllowedRoot = (deps.allowedRoots ?? []).some((root) =>
    isPathWithinBrain(path, root, deps.platform),
  );
  if (!withinAllowedRoot) {
    if (deps.projectPath === undefined) {
      return { ok: false, reason: 'no-project-bound' };
    }
    if (!isPathWithinBrain(path, deps.projectPath, deps.platform)) {
      return { ok: false, reason: 'out-of-project' };
    }
  }
  deps.showItemInFolder(path);
  return { ok: true };
}

type TrashItemRefusal = { reason: TrashItemRefusalReason; detail?: string };

type TrashItemOutcome = { ok: true } | ({ ok: false } & TrashItemRefusal);

interface TrashItemDeps {
  readonly platform: NodeJS.Platform;
  readonly realpath: (path: string) => string;
  readonly trashItem: (path: string) => Promise<void>;
}

export function extractTrashDetail(err: unknown): string | undefined {
  if (err === null || err === undefined) return undefined;
  if (err instanceof Error) {
    const localized = (err as Error & { localizedDescription?: unknown }).localizedDescription;
    if (typeof localized === 'string' && localized.length > 0) return localized;
    if (err.message.length > 0) return err.message;
    return undefined;
  }
  const stringified = String(err);
  return stringified.length > 0 ? stringified : undefined;
}

function classifyTrashError(err: unknown): TrashItemRefusalReason {
  if (!(err instanceof Error)) return 'system-error';
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EPERM' || code === 'EACCES') return 'permission-denied';
  if (code === 'ENOENT') return 'not-found';
  return 'system-error';
}

export async function moveItemToTrash(
  deps: TrashItemDeps,
  absPath: string,
  admit: ((resolvedPath: string) => boolean) | undefined,
  refuse: (resolvedPath: string) => TrashItemRefusal | null = () => null,
): Promise<TrashItemOutcome> {
  if (!validateSpawnPath(absPath, deps.platform)) {
    return { ok: false, reason: 'path-escape', detail: 'invalid path format' };
  }
  if (admit === undefined) {
    return { ok: false, reason: 'path-escape', detail: 'no project bound' };
  }
  let resolved: string;
  try {
    resolved = deps.realpath(absPath);
  } catch (err) {
    return { ok: false, reason: 'not-found', detail: extractTrashDetail(err) };
  }
  if (!admit(resolved)) {
    return { ok: false, reason: 'path-escape' };
  }
  const refusal = refuse(resolved);
  if (refusal !== null) {
    return { ok: false, ...refusal };
  }
  try {
    await deps.trashItem(resolved);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: classifyTrashError(err),
      detail: extractTrashDetail(err),
    };
  }
}

const UNSAFE_FOLDER_KIND = {
  'home-directory': 'your home folder',
  'filesystem-root': 'the top of a drive',
  'system-directory': 'a system folder',
  'volume-root': 'the top of a disk, disk image or network share',
  'app-bundle': 'an app or a folder inside one',
  trash: 'already in the Trash',
  'settings-folder': 'a folder of settings or keys for your computer or its apps',
} as const satisfies Record<CloudFolderUnsafeLocation, string>;

interface BoundFolderTrashDeps extends Omit<TrashItemDeps, 'projectPath'> {
  readonly location?: Omit<FolderLocationProbes, 'platform'>;
}

function refuseUnsafeLocation(
  deps: BoundFolderTrashDeps,
  instead: string,
): (resolved: string) => TrashItemRefusal | null {
  return (resolved) => {
    let unsafe: CloudFolderUnsafeLocation | null;
    try {
      unsafe = unsafeFolderLocation(resolved, { ...deps.location, platform: deps.platform });
    } catch (err) {
      return { reason: classifyTrashError(err), detail: extractTrashDetail(err) };
    }
    if (unsafe === null) return null;
    return {
      reason: 'permission-denied',
      detail: `This folder is ${UNSAFE_FOLDER_KIND[unsafe]}, so OpenKnowledge did not move it to the Trash. ${instead}, and remove any files you no longer want yourself.`,
    };
  };
}

export function trashBoundFolder(
  deps: BoundFolderTrashDeps,
  folder: string,
  admit: () => boolean,
): Promise<TrashItemOutcome> {
  return moveItemToTrash(
    deps,
    folder,
    admit,
    refuseUnsafeLocation(deps, 'Choose Stop syncing instead'),
  );
}

export function trashBrainFolder(
  deps: BoundFolderTrashDeps,
  folder: string,
  admit: () => boolean,
): Promise<TrashItemOutcome> {
  return moveItemToTrash(
    deps,
    folder,
    admit,
    refuseUnsafeLocation(deps, 'Delete the brain and keep its folder instead'),
  );
}

interface RecordHandoffDeps {
  readonly homedir: () => string;
  readonly appendFile: (path: string, content: string) => Promise<void>;
  readonly mkdir?: (path: string) => Promise<void>;
  readonly warn?: (message: string) => void;
}

export const STATS_FILE_NAME = 'stats.jsonl';

export async function recordHandoff(
  deps: RecordHandoffDeps,
  line: HandoffStatsLine,
): Promise<void> {
  const home = deps.homedir();
  const dir = openKnowledgeUserHomeDir(home);
  const file = join(dir, STATS_FILE_NAME);
  const json = `${JSON.stringify(line)}\n`;

  const warn = deps.warn ?? ((m: string) => console.warn(m));
  try {
    if (deps.mkdir) {
      await deps.mkdir(dir);
    }
    await deps.appendFile(file, json);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`[handoff] recordHandoff failed (telemetry skipped): ${reason}`);
  }
}
