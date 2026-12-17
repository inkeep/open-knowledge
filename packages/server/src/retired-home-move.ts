import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  LOCAL_DIR,
  OPENKNOWLEDGE_DIR,
  RETIRED_HYPHENATED_CONFIG_DIR,
  RETIRED_SHADOW_STORE_DIR,
  SERVER_AUTHORITY_REGISTRY_FILENAME,
} from '@inkeep/openknowledge-core';
import {
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  type DesktopProduct,
} from '@inkeep/openknowledge-core/constants/product';
import { errnoCodeOf } from './fs-errno.ts';
import {
  tracedRenameSync,
  tracedRmSync,
  tracedSymlinkSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from './fs-traced.ts';
import { RETIRE_SECRET_FILE, readRetireSecret } from './local-retire.ts';
import { retireLocalServer } from './local-retire-client.ts';
import { readProcessLockDetailed } from './process-lock.ts';
import {
  type ContentScope,
  contentScopesOverlap,
  liveServerAuthorityHolders,
} from './server-authority.ts';
import { readServerLock } from './server-lock.ts';

export type RetiredHomeHolder =
  | {
      readonly kind: 'background-host';
      readonly pid: number | null;
      readonly home: string;
      readonly ownerLock?: 'held' | 'unchecked';
    }
  | { readonly kind: 'server'; readonly pid: number; readonly folder: string }
  | { readonly kind: 'unverified-registry'; readonly registry: string };

export interface IgnoredConfigFolderLine {
  readonly gitignore: string;
  readonly line: number;
  readonly text: string;
}

export type ConfigFolderMove =
  | { readonly kind: 'none' }
  | { readonly kind: 'moved' }
  | { readonly kind: 'both-exist' }
  | { readonly kind: 'held'; readonly holders: readonly RetiredHomeHolder[] }
  | { readonly kind: 'failed'; readonly code: string };

export interface BrainConfigFolderReport {
  readonly folder: string;
  readonly move: ConfigFolderMove;
  readonly setAside: string | null;
  readonly ignoredBy: IgnoredConfigFolderLine | null;
}

export type HomeMove =
  | { readonly kind: 'none'; readonly home: string }
  | { readonly kind: 'moved'; readonly from: string; readonly to: string }
  | { readonly kind: 'both-exist'; readonly retired: string; readonly home: string }
  | {
      readonly kind: 'failed';
      readonly retired: string;
      readonly home: string;
      readonly code: string;
    };

export interface RetiredHomesReport {
  readonly needsStable?: true;
  readonly holders: readonly RetiredHomeHolder[];
  readonly homes: readonly HomeMove[];
  readonly setAside: readonly string[];
  readonly folders: readonly BrainConfigFolderReport[];
}

export type OwnerLockClaim = { readonly release: () => void } | 'held' | 'unknown';

export type FileLockConstructor = new (path: string) => { release(): void };

export function ownerLockClaimer(
  FileLock: FileLockConstructor | null,
): (lockPath: string) => OwnerLockClaim {
  return (lockPath) => {
    if (FileLock === null) return 'unknown';
    try {
      const lock = new FileLock(lockPath);
      return { release: () => lock.release() };
    } catch (error) {
      return error instanceof Error && error.message === 'FILE_LOCKED' ? 'held' : 'unknown';
    }
  };
}

export interface RetiredHomesOptions {
  readonly home?: string;
  readonly product?: DesktopProduct;
  readonly registryHomes?: readonly string[];
  readonly claimHostOwnerLock?: (lockPath: string) => OwnerLockClaim;
}

const NESTED_BRAIN_PARENTS = ['brains', 'folders', 'projects'] as const;
const BRAIN_FOLDER_RECORD = 'folder.json';
const OWNER_LOCK_FILE = 'gateway.owner.lock';
const IGNORED_CONFIG_FOLDER_LINES: ReadonlySet<string> = new Set([
  OPENKNOWLEDGE_DIR,
  `${OPENKNOWLEDGE_DIR}/`,
  `/${OPENKNOWLEDGE_DIR}`,
  `/${OPENKNOWLEDGE_DIR}/`,
]);

function errnoCode(error: unknown): string {
  return errnoCodeOf(error) ?? 'unknown';
}

function failureOf(error: unknown): string {
  const path = (error as { readonly path?: unknown } | null)?.path;
  return typeof path === 'string' ? `${errnoCode(error)} at ${path}` : errnoCode(error);
}

type Entry = 'missing' | 'directory' | 'link' | 'other';

function entryAt(path: string): Entry {
  try {
    const entry = lstatSync(path);
    return entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : 'other';
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw error;
  }
}

function isRetiredShadowStore(path: string): boolean {
  return (
    entryAt(path) === 'directory' &&
    existsSync(join(path, 'HEAD')) &&
    existsSync(join(path, 'objects')) &&
    !existsSync(join(path, 'config.yml'))
  );
}

function setAsideShadowStore(parent: string): string | null {
  const path = join(parent, OPENKNOWLEDGE_DIR);
  if (!isRetiredShadowStore(path)) return null;
  const target = join(parent, RETIRED_SHADOW_STORE_DIR);
  if (entryAt(target) !== 'missing')
    throw Object.assign(new Error(`${target} is in the way`), { code: 'EEXIST', path: target });
  if (entryAt(join(path, '.gitignore')) === 'missing')
    tracedWriteFileSync(join(path, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  tracedRenameSync(path, target);
  return target;
}

export function findIgnoredConfigFolderLine(folder: string): IgnoredConfigFolderLine | null {
  const gitignore = join(folder, '.gitignore');
  let text: string;
  try {
    text = readFileSync(gitignore, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => IGNORED_CONFIG_FOLDER_LINES.has(line.trim()));
  return index < 0 ? null : { gitignore, line: index + 1, text: lines[index]?.trim() ?? '' };
}

function canonicalFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return resolve(folder);
  }
}

function folderScope(folder: string): ContentScope {
  return { kind: 'tree', path: canonicalFolder(folder), excluded: [] };
}

function registryHolders(
  registries: readonly string[],
  overlapping?: ContentScope,
): RetiredHomeHolder[] {
  const holders: RetiredHomeHolder[] = [];
  for (const registry of registries) {
    const live = liveServerAuthorityHolders(registry);
    if (live.kind === 'unverified') {
      holders.push({ kind: 'unverified-registry', registry });
      continue;
    }
    for (const holder of live.holders) {
      if (overlapping !== undefined && !contentScopesOverlap(overlapping, holder.scope)) continue;
      holders.push({ kind: 'server', pid: holder.pid, folder: holder.projectDir });
    }
  }
  return holders;
}

function retiredRegistries(homes: readonly string[]): readonly string[] {
  return [
    ...new Set(
      homes.map((home) =>
        join(home, RETIRED_HYPHENATED_CONFIG_DIR, LOCAL_DIR, SERVER_AUTHORITY_REGISTRY_FILENAME),
      ),
    ),
  ];
}

function defaultRegistryHomes(home: string): readonly string[] {
  try {
    return [home, userInfo().homedir];
  } catch {
    return [home];
  }
}

function renameConfigFolder(parent: string): ConfigFolderMove {
  const retired = join(parent, RETIRED_HYPHENATED_CONFIG_DIR);
  const current = join(parent, OPENKNOWLEDGE_DIR);
  try {
    if (entryAt(retired) !== 'directory') return { kind: 'none' };
    if (entryAt(current) !== 'missing') return { kind: 'both-exist' };
    tracedRenameSync(retired, current);
    return { kind: 'moved' };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') return { kind: 'none' };
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return { kind: 'both-exist' };
    return { kind: 'failed', code };
  }
}

export function moveRetiredBrainConfigFolder(
  folder: string,
  options: { readonly registryHomes?: readonly string[] } = {},
): BrainConfigFolderReport {
  let setAside: string | null = null;
  let move: ConfigFolderMove;
  try {
    setAside = setAsideShadowStore(folder);
    if (entryAt(join(folder, RETIRED_HYPHENATED_CONFIG_DIR)) !== 'directory') {
      move = { kind: 'none' };
    } else {
      const holders = registryHolders(
        retiredRegistries(options.registryHomes ?? defaultRegistryHomes(homedir())),
        folderScope(folder),
      );
      move = holders.length > 0 ? { kind: 'held', holders } : renameConfigFolder(folder);
    }
  } catch (error) {
    move = { kind: 'failed', code: failureOf(error) };
  }
  return { folder, move, setAside, ignoredBy: findIgnoredConfigFolderLine(folder) };
}

function entriesOf(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

function recordedFolder(recordPath: string): string | null {
  let text: string;
  try {
    text = readFileSync(recordPath, 'utf8');
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const folder = (JSON.parse(text) as { folder?: unknown } | null)?.folder;
    return typeof folder === 'string' && isAbsolute(folder) ? folder : null;
  } catch {
    return null;
  }
}

function recordedBrainFolders(home: string): string[] {
  return entriesOf(join(home, 'folders')).flatMap(
    (hash) => recordedFolder(join(home, 'folders', hash, BRAIN_FOLDER_RECORD)) ?? [],
  );
}

function moveNestedConfigFolders(home: string): string | null {
  for (const parent of NESTED_BRAIN_PARENTS) {
    for (const entry of entriesOf(join(home, parent))) {
      const folder = join(home, parent, entry);
      const moved = renameConfigFolder(folder);
      if (moved.kind === 'failed') return `${moved.code} at ${folder}`;
    }
  }
  return null;
}

function linkTo(link: string, target: string): void {
  tracedSymlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  if (realpathSync.native(link) !== realpathSync.native(target))
    throw Object.assign(new Error(`${link} does not resolve to ${target}`), { code: 'ELINK' });
}

function moveLinkedHome(retired: string, current: string): HomeMove {
  if (!existsSync(retired)) {
    const pointed = resolve(dirname(retired), readlinkSync(retired));
    const renamed = join(dirname(pointed), basename(current));
    if (basename(pointed) !== basename(retired) || entryAt(renamed) !== 'directory')
      return { kind: 'failed', retired, home: current, code: `ELINK at ${pointed}` };
    linkTo(current, renamed);
  } else {
    const real = realpathSync.native(retired);
    const renamed = join(dirname(real), basename(current));
    if (basename(real) === basename(retired) && entryAt(renamed) === 'missing') {
      tracedRenameSync(real, renamed);
      linkTo(current, renamed);
    } else {
      linkTo(current, real);
    }
  }
  tracedUnlinkSync(retired);
  return { kind: 'moved', from: retired, to: current };
}

function moveHome(retired: string, current: string): HomeMove {
  try {
    if (entryAt(retired) === 'link') return moveLinkedHome(retired, current);
    tracedRenameSync(retired, current);
    return { kind: 'moved', from: retired, to: current };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' && entryAt(current) === 'directory')
      return { kind: 'none', home: current };
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      return { kind: 'both-exist', retired, home: current };
    }
    return { kind: 'failed', retired, home: current, code: failureOf(error) };
  }
}

interface HomePair {
  readonly retired: string;
  readonly current: string;
}

function homePairs(home: string, product: DesktopProduct): HomePair[] {
  const products =
    product === DESKTOP_PRODUCTS.stable ? [product] : [DESKTOP_PRODUCTS.stable, product];
  return products.flatMap((each) =>
    each.retiredUserHomeDirNames.map((retiredName) => ({
      retired: join(home, retiredName),
      current: join(home, each.userHomeDirName),
    })),
  );
}

interface HostCheck {
  readonly holders: RetiredHomeHolder[];
  readonly claims: Array<() => void>;
}

function recordedPid(raw: unknown): number | null {
  const pid = (raw as { readonly pid?: unknown } | null)?.pid;
  return typeof pid === 'number' ? pid : null;
}

function backgroundHostHolders(
  retiredHomes: readonly string[],
  claimOwnerLock: RetiredHomesOptions['claimHostOwnerLock'],
): HostCheck {
  const check: HostCheck = { holders: [], claims: [] };
  for (const home of retiredHomes) {
    const runDir = join(home, 'run');
    const record = readProcessLockDetailed({ lockName: 'gateway', lockDir: runDir });
    if (record.status === 'live') {
      check.holders.push({ kind: 'background-host', pid: record.lock.pid, home });
      continue;
    }
    if (record.status === 'incompatible' && record.reason === 'missing-fields') {
      check.holders.push({ kind: 'background-host', pid: recordedPid(record.raw), home });
      continue;
    }
    const ownerLock = join(runDir, OWNER_LOCK_FILE);
    if (!existsSync(ownerLock)) continue;
    const claim = claimOwnerLock?.(ownerLock) ?? 'unknown';
    if (claim === 'held' || claim === 'unknown') {
      check.holders.push({
        kind: 'background-host',
        pid: null,
        home,
        ownerLock: claim === 'held' || !existsSync(ownerLock) ? 'held' : 'unchecked',
      });
      continue;
    }
    check.claims.push(claim.release);
  }
  return check;
}

export function moveRetiredHomes(options: RetiredHomesOptions = {}): RetiredHomesReport {
  const home = options.home ?? homedir();
  const product = options.product ?? currentDesktopProduct();
  const pairs = homePairs(home, product);
  try {
    if (product === DESKTOP_PRODUCTS.oss) {
      const roots = new Set([home, ...(options.registryHomes ?? defaultRegistryHomes(home))]);
      const pending = [...roots].some((root) =>
        homePairs(root, DESKTOP_PRODUCTS.stable).some(
          ({ retired, current }) =>
            entryAt(retired) !== 'missing' && entryAt(current) === 'missing',
        ),
      );
      const report = { holders: [], homes: [], setAside: [], folders: [] };
      return pending ? { ...report, needsStable: true } : report;
    }
    return movePairs(home, pairs, options);
  } catch (error) {
    const [first] = pairs;
    return {
      holders: [],
      homes: [
        {
          kind: 'failed',
          retired: first?.retired ?? home,
          home: first?.current ?? home,
          code: failureOf(error),
        },
      ],
      setAside: [],
      folders: [],
    };
  }
}

function movePairs(
  home: string,
  pairs: readonly HomePair[],
  options: RetiredHomesOptions,
): RetiredHomesReport {
  const setAside = [...new Set(pairs.map(({ current }) => dirname(current)))].flatMap(
    (parent) => setAsideShadowStore(parent) ?? [],
  );
  const pending = pairs.filter(
    ({ retired, current }) => entryAt(retired) !== 'missing' && entryAt(current) === 'missing',
  );
  if (pending.length === 0) {
    return {
      holders: [],
      homes: pairs.map(({ retired, current }) =>
        entryAt(retired) === 'missing'
          ? { kind: 'none', home: current }
          : { kind: 'both-exist', retired, home: current },
      ),
      setAside,
      folders: [],
    };
  }
  const hosts = backgroundHostHolders(
    pending.map(({ retired }) => retired),
    options.claimHostOwnerLock,
  );
  const releaseClaims = () => {
    for (const release of hosts.claims.splice(0)) release();
  };
  try {
    const holders = [
      ...hosts.holders,
      ...registryHolders(retiredRegistries(options.registryHomes ?? defaultRegistryHomes(home))),
    ];
    if (holders.length > 0) return { holders, homes: [], setAside, folders: [] };
    if (process.platform === 'win32') releaseClaims();
    const homes: HomeMove[] = [];
    const folders: BrainConfigFolderReport[] = [];
    for (const { retired, current } of pairs) {
      const moved = movePair(retired, current, folders);
      homes.push(moved);
      if (moved.kind === 'failed') break;
    }
    return { holders: [], homes, setAside, folders };
  } finally {
    releaseClaims();
  }
}

function movePair(retired: string, current: string, folders: BrainConfigFolderReport[]): HomeMove {
  try {
    if (entryAt(retired) === 'missing') return { kind: 'none', home: current };
    if (entryAt(current) !== 'missing') return { kind: 'both-exist', retired, home: current };
    const nestedFailure = moveNestedConfigFolders(retired);
    if (nestedFailure !== null)
      return { kind: 'failed', retired, home: current, code: nestedFailure };
    for (const folder of recordedBrainFolders(retired))
      folders.push(moveRetiredBrainConfigFolder(folder, { registryHomes: [] }));
    return moveHome(retired, current);
  } catch (error) {
    return { kind: 'failed', retired, home: current, code: failureOf(error) };
  }
}

const OWNER_LOCK_WAIT_MS = 10_000;
const OWNER_LOCK_POLL_MS = 100;

function waitsOnOwnerLockOnly(report: RetiredHomesReport): boolean {
  return (
    report.holders.length > 0 &&
    report.holders.every(
      (holder) => holder.kind === 'background-host' && holder.ownerLock === 'held',
    )
  );
}

export async function moveRetiredHomesOnceFree(
  options: RetiredHomesOptions = {},
): Promise<RetiredHomesReport> {
  const deadline = Date.now() + OWNER_LOCK_WAIT_MS;
  const setAside: string[] = [];
  for (;;) {
    const report = moveRetiredHomes(options);
    setAside.push(...report.setAside);
    if (!waitsOnOwnerLockOnly(report) || Date.now() >= deadline) return { ...report, setAside };
    await new Promise((settle) => setTimeout(settle, OWNER_LOCK_POLL_MS));
  }
}

export function retiredHomesBlockStart(report: RetiredHomesReport): boolean {
  return (
    report.needsStable === true ||
    report.holders.length > 0 ||
    report.homes.some((move) => move.kind === 'failed')
  );
}

const RETIRE_WAIT_MS = 20_000;
const FOLDER_STATE_KEY_LENGTH = 32;

function retiredServerLockDirs(home: string, folder: string, pid: number): string[] {
  const key = createHash('sha256')
    .update(canonicalFolder(folder))
    .digest('hex')
    .slice(0, FOLDER_STATE_KEY_LENGTH);
  const candidates = [
    ...Object.values(DESKTOP_PRODUCTS).flatMap((product) =>
      product.retiredUserHomeDirNames.map((name) =>
        join(home, name, 'folders', key, RETIRED_HYPHENATED_CONFIG_DIR, LOCAL_DIR),
      ),
    ),
    join(folder, RETIRED_HYPHENATED_CONFIG_DIR, LOCAL_DIR),
  ];
  return candidates.filter((lockDir) => readServerLock(lockDir)?.pid === pid);
}

export async function retireRetiredHomeServers(
  holders: readonly RetiredHomeHolder[],
  home: string = homedir(),
): Promise<void> {
  for (const holder of holders) {
    if (holder.kind !== 'server') continue;
    for (const lockDir of retiredServerLockDirs(home, holder.folder, holder.pid)) {
      const secret = await readRetireSecret(lockDir);
      await retireLocalServer(
        lockDir,
        {
          readLock: readServerLock,
          readFile: (path) => {
            if (path === join(lockDir, RETIRE_SECRET_FILE)) return secret;
            try {
              return readFileSync(path, 'utf8');
            } catch {
              return null;
            }
          },
          removeFile: (path) => tracedRmSync(path, { force: true }),
          fetch: (url, init) =>
            fetch(url, { ...init, signal: AbortSignal.timeout(RETIRE_WAIT_MS) }),
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
          now: Date.now,
        },
        { timeoutMs: RETIRE_WAIT_MS },
      );
    }
  }
}
