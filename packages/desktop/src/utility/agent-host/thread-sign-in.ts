import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  CLOUD_SIGN_IN_FILE_RETRY_MS,
  type CloudTokenResult,
  requestCloudTokenResult,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  atomicWriteFile,
  backgroundHostPaths,
  readGatewayDiscovery,
} from '@inkeep/openknowledge-core/server';
import type { AgentCliSandboxAccess } from '@inkeep/openknowledge-server';

const REFRESH_LEAD_MS = 60_000;
const LAUNCH_WAIT_MS = 5_000;
const SIGN_IN_FILE = 'sign-in.json';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'] as const;

export interface ThreadSignIns extends AgentCliSandboxAccess {
  end(threadId: string): Promise<void>;
  stopRefreshing(threadId: string): void;
}

type IssueKind = Exclude<CloudTokenResult['kind'], 'token'> | 'no-gateway';

export type ThreadSignInIssue =
  | { readonly threadId: string; readonly kind: IssueKind }
  | { readonly threadId: string; readonly kind: 'error'; readonly err: unknown };

function signInPrefix(owner: 'agent' | 'terminal', hostDir: string): string {
  return `ok-${owner}-sign-in-${createHash('sha256').update(hostDir).digest('hex').slice(0, 12)}-`;
}

export function threadSignInPrefix(hostDir: string): string {
  return signInPrefix('agent', hostDir);
}

export function terminalSignInPrefix(hostDir: string): string {
  return signInPrefix('terminal', hostDir);
}

function cloudHostsOf(resource: string | undefined): readonly string[] {
  return resource === undefined ? [] : [new URL(resource).hostname];
}

export function sandboxWholeHosts(resource: string | undefined): readonly string[] {
  return [...cloudHostsOf(resource), ...LOOPBACK_HOSTS];
}

export async function sweepThreadSignIns(prefix: string, root: string = tmpdir()): Promise<void> {
  const names = await readdir(root).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) => rm(join(root, name), { recursive: true, force: true }).catch(() => {})),
  );
}

const CURSOR_DIR = '.cursor';
const CURSOR_SANDBOX_FILE = 'sandbox.json';

function cursorSandboxPolicy(allowedDomains: readonly string[]): string {
  return JSON.stringify({ networkPolicy: { allow: allowedDomains } });
}

export async function writeCursorSandboxAllowlist(
  workDir: string,
  allowedDomains: readonly string[],
): Promise<void> {
  await mkdir(join(workDir, CURSOR_DIR), { recursive: true });
  await writeFile(
    join(workDir, CURSOR_DIR, CURSOR_SANDBOX_FILE),
    cursorSandboxPolicy(allowedDomains),
  );
}

export interface CursorFolderAllowlist {
  acquire(threadId: string): Promise<void>;
  release(threadId: string): Promise<void>;
}

interface CursorFolderLease {
  readonly content: string;
  readonly createdDir: boolean;
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

async function readCursorLease(leasePath: string): Promise<CursorFolderLease | null> {
  let raw: string;
  try {
    raw = await readFile(leasePath, 'utf8');
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const { content, createdDir } = parsed as Record<string, unknown>;
    return typeof content === 'string' ? { content, createdDir: createdDir === true } : null;
  } catch {
    return null;
  }
}

async function releaseCursorLease(
  folder: string,
  leasePath: string,
  lease: CursorFolderLease,
): Promise<void> {
  const dir = join(folder, CURSOR_DIR);
  const path = join(dir, CURSOR_SANDBOX_FILE);
  const current = await readFile(path, 'utf8').catch((err: unknown) => {
    if (missing(err)) return undefined;
    throw err;
  });
  if (current === lease.content)
    await unlink(path).catch((err: unknown) => {
      if (!missing(err)) throw err;
    });
  if (lease.createdDir) await rmdir(dir).catch(() => {});
  await rm(leasePath, { force: true });
}

export async function sweepCursorFolderLease(folder: string, leasePath: string): Promise<void> {
  const lease = await readCursorLease(leasePath);
  if (lease === null) await rm(leasePath, { force: true });
  else await releaseCursorLease(folder, leasePath, lease);
}

export function createCursorFolderAllowlist(
  folder: string,
  leasePath: string,
  allowedDomains: readonly string[],
): CursorFolderAllowlist {
  const holders = new Set<string>();
  let owned: CursorFolderLease | null = null;
  let queue: Promise<void> = Promise.resolve();
  const serial = (step: () => Promise<void>) => {
    const next = queue.then(step);
    queue = next.catch(() => {});
    return next;
  };

  return {
    acquire: (threadId) =>
      serial(async () => {
        if (owned) {
          holders.add(threadId);
          return;
        }
        const dir = join(folder, CURSOR_DIR);
        const file = join(dir, CURSOR_SANDBOX_FILE);
        const kept = await readCursorLease(leasePath);
        if (kept !== null) {
          const current = await readFile(file, 'utf8').catch((err: unknown) => {
            if (missing(err)) return undefined;
            throw err;
          });
          if (current === kept.content) {
            owned = kept;
            holders.add(threadId);
            return;
          }
          await rm(leasePath, { force: true });
        }
        const linked = await lstat(dir).then(
          (entry) => entry.isSymbolicLink(),
          () => false,
        );
        if (linked) {
          holders.add(threadId);
          return;
        }
        const createdDir = (await mkdir(dir, { recursive: true })) !== undefined;
        const lease = { content: cursorSandboxPolicy(allowedDomains), createdDir };
        try {
          await atomicWriteFile(leasePath, JSON.stringify(lease));
          await writeFile(file, lease.content, { flag: 'wx' });
        } catch (err) {
          await rm(leasePath, { force: true }).catch(() => {});
          if (createdDir) await rmdir(dir).catch(() => {});
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          holders.add(threadId);
          return;
        }
        owned = lease;
        holders.add(threadId);
      }),
    release: (threadId) =>
      serial(async () => {
        if (!holders.delete(threadId) || holders.size > 0 || owned === null) return;
        const lease = owned;
        owned = null;
        await releaseCursorLease(folder, leasePath, lease);
      }),
  };
}

interface RefreshOutcome {
  readonly issue: ThreadSignInIssue | null;
  readonly delay: number;
}

interface ThreadSignIn {
  readonly resource: string;
  readonly dir: Promise<string>;
  accountId?: string;
  timer?: ReturnType<typeof setTimeout>;
  lastKind?: ThreadSignInIssue['kind'] | 'token';
  writing?: Promise<RefreshOutcome>;
}

function gatewayHosts(): readonly string[] {
  const product = currentDesktopProduct();
  if (!product.backgroundHost) return [];
  const discovery = readGatewayDiscovery(backgroundHostPaths(product));
  return discovery === null ? [] : [new URL(discovery.url).host];
}

export function createThreadSignIns(
  currentResource: () => string | undefined,
  deps: {
    readonly prefix: string;
    readonly requestToken?: typeof requestCloudTokenResult;
    readonly root?: string;
    readonly now?: () => number;
    readonly launchWaitMs?: number;
    readonly appHosts?: () => readonly string[];
    readonly onIssue?: (issue: ThreadSignInIssue) => void;
  },
): ThreadSignIns {
  const appHosts = deps.appHosts ?? gatewayHosts;
  const requestToken = deps.requestToken ?? requestCloudTokenResult;
  const now = deps.now ?? Date.now;
  const threads = new Map<string, ThreadSignIn>();
  const live = (threadId: string, thread: ThreadSignIn) => threads.get(threadId) === thread;

  const failed = (threadId: string, err: unknown): RefreshOutcome => ({
    issue: { threadId, kind: 'error', err },
    delay: CLOUD_SIGN_IN_FILE_RETRY_MS,
  });

  const writeSignIn = async (
    threadId: string,
    thread: ThreadSignIn,
    result: CloudTokenResult,
  ): Promise<RefreshOutcome> => {
    try {
      const path = join(await thread.dir, SIGN_IN_FILE);
      if (result.kind !== 'token') {
        if (result.kind === 'signed-out') await rm(path, { force: true });
        return {
          issue: { threadId, kind: result.kind },
          delay: CLOUD_SIGN_IN_FILE_RETRY_MS,
        };
      }
      if (thread.accountId !== undefined && result.accountId !== thread.accountId) {
        await rm(path, { force: true });
        return {
          issue: { threadId, kind: 'signed-out' },
          delay: CLOUD_SIGN_IN_FILE_RETRY_MS,
        };
      }
      thread.accountId = result.accountId;
      await atomicWriteFile(
        path,
        JSON.stringify({
          resource: thread.resource,
          token: result.token,
          expiresAt: result.expiresAt,
        }),
        { mode: 0o600 },
      );
      return {
        issue: null,
        delay: Math.max(result.expiresAt - now() - REFRESH_LEAD_MS, CLOUD_SIGN_IN_FILE_RETRY_MS),
      };
    } catch (err) {
      return failed(threadId, err);
    }
  };

  const refresh = async (threadId: string, thread: ThreadSignIn): Promise<void> => {
    if (!live(threadId, thread)) return;
    let outcome: RefreshOutcome;
    try {
      const result = await requestToken(homedir(), thread.resource, { env: {} });
      if (!live(threadId, thread)) return;
      thread.writing = writeSignIn(threadId, thread, result);
      outcome = await thread.writing;
    } catch (err) {
      outcome = failed(threadId, err);
    }
    if (!live(threadId, thread)) return;
    const kind = outcome.issue?.kind ?? 'token';
    if (outcome.issue !== null && kind !== thread.lastKind) deps.onIssue?.(outcome.issue);
    thread.lastKind = kind;
    thread.timer = setTimeout(() => void refresh(threadId, thread), outcome.delay);
    thread.timer.unref?.();
  };

  const ending = new Map<string, Promise<void>>();

  const removeFolder = async (thread: ThreadSignIn): Promise<void> => {
    await thread.writing;
    await thread.dir.then(
      (dir) => rm(dir, { recursive: true, force: true }),
      () => {},
    );
  };

  const end = (threadId: string): Promise<void> => {
    const thread = threads.get(threadId);
    if (!thread) return ending.get(threadId) ?? Promise.resolve();
    threads.delete(threadId);
    clearTimeout(thread.timer);
    const removal = removeFolder(thread);
    ending.set(threadId, removal);
    const forget = () => {
      if (ending.get(threadId) === removal) ending.delete(threadId);
    };
    void removal.then(forget, forget);
    return removal;
  };

  const stopRefreshing = (threadId: string): void => {
    const thread = threads.get(threadId);
    if (!thread) return;
    threads.delete(threadId);
    clearTimeout(thread.timer);
  };

  return {
    get wholeHosts() {
      return sandboxWholeHosts(currentResource());
    },
    scopedHosts: async (threadId: string) => {
      const hosts = appHosts();
      if (hosts.length === 0) deps.onIssue?.({ threadId, kind: 'no-gateway' });
      return [...cloudHostsOf(currentResource()), ...hosts];
    },
    async threadEnv(threadId): Promise<Readonly<Record<string, string>>> {
      const previous = end(threadId);
      const resource = currentResource();
      if (resource === undefined) {
        await previous;
        return {};
      }
      const thread: ThreadSignIn = {
        resource,
        dir: previous.then(() => mkdtemp(join(deps.root ?? tmpdir(), deps.prefix))),
      };
      threads.set(threadId, thread);
      const dir = await thread.dir.catch((error: unknown) => {
        if (live(threadId, thread)) threads.delete(threadId);
        throw error;
      });
      await Promise.race([
        refresh(threadId, thread),
        sleep(deps.launchWaitMs ?? LAUNCH_WAIT_MS, undefined, { ref: false }),
      ]);
      return { [CLOUD_SIGN_IN_FILE_ENV]: join(dir, SIGN_IN_FILE) };
    },
    end,
    stopRefreshing,
  };
}
