import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ALL_EDITOR_IDS,
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  type DesktopProductName,
  type IndexedBrain,
  isPreStampCloudSkillMd,
  openKnowledgeSkillTextFor,
  parseFrontmatterRecord,
  pathShimBinDir,
  pathShimMarkerPath,
  resolveDesktopProductName,
  SKILL_DESCRIPTION_MAX_CHARS,
  skillRootsReadBy,
  stripFrontmatter,
  withBrainIndex,
  withSyncedFolders,
} from '@inkeep/openknowledge-core';
import {
  CHANNEL_PRODUCTS,
  PROTECTED_DESKTOP_PRODUCTS,
} from '@inkeep/openknowledge-core/constants/product';
import { atomicWriteFileSync, backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import {
  BUNDLE_SKILL_NAME,
  resolveBundledSkillDir,
} from '@inkeep/openknowledge-server/cli-support';
import { cloudSkillFolderState, cloudSkillRootDir } from './cloud-skill-roots.ts';
import {
  brainIndexFiles,
  brainIndexPath,
  cachedDiscoveryCatalog,
  type DiscoveryCatalog,
  readSyncedFolders,
  type SyncedFolder,
} from './discovery-catalog.ts';

export {
  cachedDiscoveryCatalog,
  cloudCliOnPath,
  type DiscoveryCatalog,
  readBrainIndex,
  type SyncedFolder,
  syncedFoldersInstructions,
} from './discovery-catalog.ts';

export const DISCOVERY_BASE_HASH_KEY = 'openknowledge-base-hash';
export const DISCOVERY_ACCOUNT_KEY = 'openknowledge-account';

type Env = Readonly<Record<string, string | undefined>>;

type DiscoverySkillRefreshAction = 'updated' | 'unchanged' | 'kept-stale' | 'conflict' | 'failed';

export interface DiscoverySkillRefreshEntry {
  readonly path: string;
  readonly action: DiscoverySkillRefreshAction;
  readonly error?: string;
}

const SKILL_CHANGELOG = '_changelog.md';

const OWNED_METADATA_KEYS = new Set([DISCOVERY_BASE_HASH_KEY, DISCOVERY_ACCOUNT_KEY]);

function normalized(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export function discoverySkillBaseHash(text: string): string | undefined {
  const record = parseFrontmatterRecord(normalized(text));
  if (record === null) return undefined;
  const { description: _description, metadata, ...rest } = record;
  const kept =
    typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
      ? Object.fromEntries(
          Object.entries(metadata).filter(([key]) => !OWNED_METADATA_KEYS.has(key)),
        )
      : metadata;
  const base = JSON.stringify([rest, kept ?? null, stripFrontmatter(normalized(text)).body]);
  return createHash('sha256').update(base).digest('hex');
}

function discoveryAccountTag(account: string): string {
  return createHash('sha256').update(account).digest('hex').slice(0, 16);
}

function metadataOf(text: string): Record<string, unknown> {
  const metadata = parseFrontmatterRecord(normalized(text))?.metadata;
  return typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

const DESCRIPTION_LINE = /^description: .*$/m;
const METADATA_LINE = /^metadata:\n/m;

function renderDiscoverySkill(
  shipped: string,
  brains: readonly IndexedBrain[],
  folders: readonly SyncedFolder[],
  accountTag: string | undefined,
): string {
  const source = normalized(shipped);
  const record = parseFrontmatterRecord(source);
  const description = record?.description;
  const baseHash = discoverySkillBaseHash(source);
  if (
    typeof description !== 'string' ||
    baseHash === undefined ||
    !DESCRIPTION_LINE.test(source) ||
    !METADATA_LINE.test(source)
  )
    throw new Error('The bundled discovery skill has no description or metadata block.');
  const withFolders = withSyncedFolders(
    description,
    folders.map(({ folder, projectId: brainId }) => ({
      path: folder,
      project: named(brains, brainId),
    })),
    SKILL_DESCRIPTION_MAX_CHARS,
  );
  const stamped = [
    `  ${DISCOVERY_BASE_HASH_KEY}: ${baseHash}`,
    ...(accountTag === undefined ? [] : [`  ${DISCOVERY_ACCOUNT_KEY}: ${accountTag}`]),
  ].join('\n');
  return source
    .replace(
      DESCRIPTION_LINE,
      () =>
        `description: ${JSON.stringify(withBrainIndex(withFolders, brains, SKILL_DESCRIPTION_MAX_CHARS))}`,
    )
    .replace(METADATA_LINE, () => `metadata:\n${stamped}\n`);
}

function named(brains: readonly IndexedBrain[], id: string): string | undefined {
  const brain = brains.find((entry) => entry.id === id);
  return brain?.qualifiedName ?? brain?.name;
}

function namesPrincipal(account: string): boolean {
  return !account.endsWith('|');
}

function keepsCachedNames(catalog: DiscoveryCatalog, recordedTag: unknown): boolean {
  return (
    catalog.kind === 'incomplete' &&
    namesPrincipal(catalog.account) &&
    recordedTag === discoveryAccountTag(catalog.account)
  );
}

export function writeBrainIndex(
  home: string,
  catalog: DiscoveryCatalog,
  product: DesktopProduct = currentDesktopProduct(),
): void {
  if (catalog.kind === 'incomplete') {
    let recorded: unknown;
    try {
      recorded = (
        JSON.parse(readFileSync(brainIndexPath(home, product), 'utf8')) as {
          account?: unknown;
        } | null
      )?.account;
    } catch {
      recorded = undefined;
    }
    if (keepsCachedNames(catalog, recorded)) return;
  }
  const brains =
    catalog.kind === 'complete'
      ? catalog.projects.map(({ id, name, qualifiedName, description }) => ({
          ...(id === undefined ? {} : { id }),
          name,
          ...(qualifiedName === undefined ? {} : { qualifiedName }),
          ...(description === undefined ? {} : { description }),
        }))
      : [];
  const account =
    catalog.kind === 'complete'
      ? {
          catalogAccount: catalog.account,
          ...(namesPrincipal(catalog.account)
            ? { account: discoveryAccountTag(catalog.account) }
            : {}),
        }
      : {};
  const { path, earlierPath } = brainIndexFiles(home, product);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify({ ...account, brains, projects: brains })}\n`, {
    mode: 0o600,
  });
  rmSync(earlierPath, { force: true });
}

export function cloudCliInstalled(
  home: string,
  channel: DesktopProductName = resolveDesktopProductName(),
  platform: string = process.platform,
  xdgConfigHome: string | undefined = process.env.XDG_CONFIG_HOME,
): boolean {
  return (
    existsSync(pathShimMarkerPath(channel, home, platform, xdgConfigHome)) &&
    existsSync(join(pathShimBinDir(channel, home), DESKTOP_PRODUCTS[channel].cliCommandName))
  );
}

function userRootDirs(home: string, env: Env, name: string): string[] {
  const dirs = new Set<string>();
  for (const editor of ALL_EDITOR_IDS)
    for (const root of skillRootsReadBy(editor, 'user'))
      dirs.add(join(cloudSkillRootDir('user', home, root, env), name));
  return [...dirs];
}

export function recordedDiscoveryBaseHashMatches(installed: string): boolean | undefined {
  const recorded = metadataOf(installed)[DISCOVERY_BASE_HASH_KEY];
  return typeof recorded === 'string' ? discoverySkillBaseHash(installed) === recorded : undefined;
}

function generatedUnchanged(installed: string, shippedHash: string | undefined): boolean {
  const hash = discoverySkillBaseHash(installed);
  if (hash === undefined) return false;
  const recorded = metadataOf(installed)[DISCOVERY_BASE_HASH_KEY];
  return hash === recorded || hash === shippedHash;
}

function extraFiles(dir: string): string[] {
  return readdirSync(dir).filter(
    (name) => name !== 'SKILL.md' && name !== SKILL_CHANGELOG && !name.startsWith('.SKILL.md.'),
  );
}

export function holdsFilesBesideSkillMd(dir: string): boolean {
  return extraFiles(dir).length > 0;
}

function editionsNamedIn(text: string): DesktopProduct[] {
  const words = new Set(
    (stripFrontmatter(normalized(text)).body.match(/[\w@/.-]+/g) ?? []).map((word) =>
      word.replace(/\.+$/, ''),
    ),
  );
  return PROTECTED_DESKTOP_PRODUCTS.filter((product) => words.has(product.cliCommandName));
}

export type DiscoverySkillCopy =
  | { readonly kind: 'ours' | 'changed' }
  | { readonly kind: 'other-edition'; readonly writer: DesktopProduct | undefined };

export function classifyDiscoverySkillCopy(
  dir: string,
  product: DesktopProduct,
  shippedSkillMd: string = readFileSync(
    join(resolveBundledSkillDir('discovery'), 'SKILL.md'),
    'utf8',
  ),
): DiscoverySkillCopy {
  const installed = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const preStamp = isPreStampCloudSkillMd(installed, (text) =>
    createHash('sha256').update(text).digest('hex'),
  );
  const named = preStamp ? [CHANNEL_PRODUCTS.cloud] : editionsNamedIn(installed);
  const writer = named.length === 1 ? named[0] : undefined;
  const unchanged =
    preStamp ||
    generatedUnchanged(
      installed,
      discoverySkillBaseHash(openKnowledgeSkillTextFor(shippedSkillMd, writer ?? product)),
    );
  if (extraFiles(dir).length > 0 || !unchanged) return { kind: 'changed' };
  return writer?.cliCommandName === product.cliCommandName
    ? { kind: 'ours' }
    : { kind: 'other-edition', writer };
}

function publish(dir: string, before: string, next: string): void {
  const target = join(dir, 'SKILL.md');
  const staged = join(dir, `.SKILL.md.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(staged, next, { flag: 'wx' });
  try {
    if (readFileSync(target, 'utf8') !== before)
      throw new Error(`${target} changed while it was being refreshed.`);
    renameSync(staged, target);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

export interface RefreshDiscoverySkillOptions {
  readonly home: string;
  readonly catalog: DiscoveryCatalog;
  readonly env?: Env;
  readonly shippedSkillMd?: string;
  readonly syncedFolders?: readonly SyncedFolder[];
  readonly channel?: 'stable' | 'beta' | 'cloud' | 'dev';
}

export function refreshDiscoverySkillIndex(
  options: RefreshDiscoverySkillOptions,
): DiscoverySkillRefreshEntry[] {
  const env = options.env ?? process.env;
  const product = DESKTOP_PRODUCTS[options.channel ?? resolveDesktopProductName()];
  const shipped = openKnowledgeSkillTextFor(
    options.shippedSkillMd ??
      readFileSync(join(resolveBundledSkillDir('discovery'), 'SKILL.md'), 'utf8'),
    product,
  );
  const shippedHash = discoverySkillBaseHash(shipped);
  const { catalog } = options;
  const tag = catalog.kind === 'signed-out' ? undefined : discoveryAccountTag(catalog.account);
  const entries: DiscoverySkillRefreshEntry[] = [];
  for (const dir of userRootDirs(options.home, env, BUNDLE_SKILL_NAME.discovery)) {
    const path = join(dir, 'SKILL.md');
    const state = cloudSkillFolderState(dir, { env });
    if (state === 'absent' || state === 'foreign') continue;
    if (state === 'unreadable') {
      entries.push({ path, action: 'failed', error: `Could not read ${path}.` });
      continue;
    }
    try {
      const installed = readFileSync(path, 'utf8');
      if (extraFiles(dir).length > 0 || !generatedUnchanged(installed, shippedHash)) {
        entries.push({ path, action: 'conflict' });
        continue;
      }
      if (keepsCachedNames(catalog, metadataOf(installed)[DISCOVERY_ACCOUNT_KEY])) {
        entries.push({ path, action: 'kept-stale' });
        continue;
      }
      const next = renderDiscoverySkill(
        shipped,
        catalog.kind === 'complete' ? catalog.projects : [],
        catalog.kind === 'signed-out'
          ? []
          : (options.syncedFolders ?? readSyncedFolders(options.home, product)),
        catalog.kind === 'complete' ? tag : undefined,
      );
      if (next === normalized(installed)) {
        entries.push({ path, action: 'unchanged' });
        continue;
      }
      publish(dir, installed, next);
      entries.push({ path, action: 'updated' });
    } catch (error) {
      entries.push({
        path,
        action: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return entries;
}

const SKILL_REFRESH_LOG_MAX_BYTES = 256 * 1024;

export function skillRefreshLog(
  home: string,
  channel: DesktopProductName = resolveDesktopProductName(),
): (message: string) => void {
  return (message) => {
    try {
      const logs = dirname(backgroundHostPaths(DESKTOP_PRODUCTS[channel], home).logPath);
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      const path = join(logs, 'skill-refresh.log');
      const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
      const subjectOf = (text: string) => {
        const rest = text.slice(text.indexOf(': ') + 2);
        const detail = rest.endsWith(')') ? rest.lastIndexOf(' (') : -1;
        return detail === -1 ? rest : rest.slice(0, detail);
      };
      const subject = subjectOf(message);
      const last = previous
        .trimEnd()
        .split('\n')
        .findLast((line) => subjectOf(line.slice(line.indexOf(' ') + 1)) === subject);
      if (last?.endsWith(` ${message}`)) return;
      if (Buffer.byteLength(previous) > SKILL_REFRESH_LOG_MAX_BYTES)
        try {
          renameSync(path, `${path}.1`);
        } catch {}
      appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    } catch {}
  };
}

function failureText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export function refreshDiscoverySkill(
  home: string,
  log: (message: string) => void,
  catalog?: DiscoveryCatalog,
  channel: 'stable' | 'beta' | 'cloud' | 'dev' = resolveDesktopProductName(),
): void {
  const product = DESKTOP_PRODUCTS[channel];
  if (catalog !== undefined)
    try {
      writeBrainIndex(home, catalog, product);
    } catch (error) {
      log(`brain index write failed: ${failureText(error)}`);
    }
  try {
    const current = catalog ?? cachedDiscoveryCatalog(home, product);
    for (const entry of refreshDiscoverySkillIndex({ home, catalog: current, channel }))
      if (entry.action !== 'unchanged' && entry.action !== 'kept-stale')
        log(
          `discovery skill ${entry.action}: ${entry.path}${entry.error ? ` (${entry.error})` : ''}`,
        );
  } catch (error) {
    log(`discovery skill refresh failed: ${failureText(error)}`);
  }
}

export function discoverySkillRefresher(
  home: string,
  log: (message: string) => void,
  channel: 'stable' | 'beta' | 'cloud' | 'dev' = resolveDesktopProductName(),
): (catalog?: DiscoveryCatalog) => void {
  return (catalog) => refreshDiscoverySkill(home, log, catalog, channel);
}
