import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  isValidAgentSkillName,
  parseFrontmatterRecord,
  renamedSkillName,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_IMPORT_MAX_TOTAL_BYTES,
  type SkillDiscover,
  type SkillPreview,
  SkillRegistryUnreachableError,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import {
  acquiredBundleTooLarge,
  discoverSkillDirs,
  discoverWellKnownSkills,
  type FetchedListing,
  fetchSource,
  fetchSourceListing,
  GitFetchFailedError,
  inspectPluginBundleDir,
  inspectPluginSource,
  packMarkerOf,
  parseSkillDir,
  parseSkillsShWebsiteSource,
  parseSource,
  type ResolvedSkillsShImportSource,
  readSkillDirMeta,
  readWellKnownIndex,
  resolveSkillsShImportSource,
  SkillFetchError,
  type SourceSpec,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core/skills-catalog';
import { BrainOperationError } from '../brain-operation-error.ts';
import { tracedMkdirSync, tracedRmSync, tracedWriteFileSync } from '../fs-traced.ts';
import { getLogger } from '../logger.ts';
import { insideDir } from '../machine-skill-operations.ts';
import { importedBundleLimitError } from '../services/skill-import.ts';
import { GIT_URL_NOT_ALLOWED, isDisallowedGitSpec } from '../skill-git-spec-guard.ts';
import type { RecordedFolderUpdate } from '../skill-reimport-plan.ts';
import { fetchCachedListing } from '../skill-source-cache.ts';
import {
  chooseReimportDirs,
  chosenSkillDir,
  fetchPickedFolders,
  publisherFromSource,
  recordsSkillFolder,
  skillFolderWithin,
} from '../skill-source-folders.ts';
import {
  type AcquiredSourceSkills,
  type LocalSkillImports,
  type LocalSkillSources,
  namedSkillMissing,
  type SourceSkill,
  type SourceSkillResult,
  type SourceSkillWanted,
  UNNAMED_SOURCE_SKILL as UNNAMED_SKILL,
} from '../skills-served/local-skill-sources.ts';
import {
  acquireMarketplaceSkill,
  discoverMarketplaceSkills,
  isBinary,
  type MarketplaceSkill,
  SourceNotAvailableError,
} from './acquire.ts';

export interface SkillSourcePick {
  readonly dir: string;
  readonly upstreamSkill: string;
  readonly subpath?: string;
  readonly folder?: RecordedFolderUpdate;
}

type SkillSourcePicked =
  | { readonly kind: 'picked'; readonly pick: SkillSourcePick }
  | {
      readonly kind: 'not-found';
      readonly name?: string;
      readonly available?: readonly string[];
    }
  | { readonly kind: 'failed'; readonly error: unknown };

export interface OpenedSkillSource {
  readonly ref?: string;
  readonly publisher?: string;
  readonly root?: string;
  readonly picked: ReadonlyMap<string, SkillSourcePicked>;
  readonly viaMarketplace?: true;
  readonly close: () => void;
}

type Lookup = readonly [key: string, name: string];

const log = getLogger('skill-sources');

function marketplaceMiss(error: unknown): boolean {
  if (error instanceof WebsiteSkillPolicyError) return false;
  if (!(error instanceof SkillFetchError || error instanceof SourceNotAvailableError)) return false;
  log.info(
    { event: 'skill-source.marketplace-fallback', reason: error.message },
    '[skill-sources] the marketplace cannot serve this source; acquiring it directly',
  );
  return true;
}

async function acquireDirectly<T>(miss: unknown, acquire: () => Promise<T>): Promise<T> {
  try {
    return await acquire();
  } catch (error) {
    if (!(miss instanceof SkillRegistryUnreachableError) || !(error instanceof GitFetchFailedError))
      throw error;
    log.info(
      { event: 'skill-source.direct-fetch-failed' },
      '[skill-sources] the marketplace is down and the source could not be fetched directly',
    );
    throw new SkillRegistryUnreachableError(
      `${miss.message.replace(/\.$/, '')}. Fetching the source directly also failed.`,
      { cause: error },
    );
  }
}

function sourceProblem(status: 400 | 404, title: string, detail?: string): BrainOperationError {
  return new BrainOperationError({
    status,
    type:
      status === 404
        ? 'urn:openknowledge:error:not-found'
        : 'urn:openknowledge:error:invalid-request',
    title,
    ...(detail === undefined ? {} : { options: { detail } }),
  });
}

async function fromMarketplace(
  source: string,
  requested: readonly string[],
  fetchImpl: typeof fetch,
  scratch: string,
  preResolved: { readonly name: string; readonly source: ResolvedSkillsShImportSource } | undefined,
  websiteFetch: typeof fetch,
): Promise<{ readonly picked: Map<string, SkillSourcePicked> } | { readonly miss: unknown }> {
  const acquired: MarketplaceSkill[] = [];
  for (const name of requested) {
    try {
      acquired.push(
        await acquireMarketplaceSkill(
          source,
          name || undefined,
          { registry: fetchImpl, website: { fetch: websiteFetch } },
          { fileBytes: SKILL_IMPORT_MAX_FILE_BYTES, totalBytes: SKILL_IMPORT_MAX_TOTAL_BYTES },
          name === preResolved?.name ? preResolved.source : undefined,
        ),
      );
    } catch (error) {
      if (marketplaceMiss(error)) return { miss: error };
      throw error;
    }
  }
  const picked = new Map<string, SkillSourcePicked>();
  for (const [index, skill] of acquired.entries()) {
    if (!isValidAgentSkillName(skill.name))
      throw sourceProblem(400, 'Invalid skill name.', skill.name);
    const dir = join(scratch, String(index), skill.name);
    for (const file of skill.files) {
      const abs = insideDir(dir, file.path);
      if (abs === null) throw new SkillFetchError(`Unsafe file path in skill: ${file.path}`);
      tracedMkdirSync(dirname(abs), { recursive: true });
      tracedWriteFileSync(abs, file.bytes);
    }
    picked.set(requested[index] ?? skill.name, {
      kind: 'picked',
      pick: { dir, upstreamSkill: skill.name },
    });
  }
  return { picked };
}

function allowedSpec(spec: SourceSpec | null): SourceSpec {
  if (!spec)
    throw sourceProblem(
      400,
      'Unrecognized import source.',
      'Expected owner/repo, a git URL, a website source, a local path, or a skills.sh URL.',
    );
  if (isDisallowedGitSpec(spec)) throw new SourceNotAvailableError(GIT_URL_NOT_ALLOWED);
  return spec;
}

async function fromWebsite(
  spec: SourceSpec & { kind: 'well-known' },
  requested: readonly Lookup[],
  cleanups: (() => void)[],
  websiteFetch: typeof fetch,
): Promise<Map<string, SkillSourcePicked>> {
  const index = await readWellKnownIndex(spec.origin, { fetchImpl: websiteFetch });
  const available = index.skills.map((skill) => skill.name);
  const picked = new Map<string, SkillSourcePicked>();
  for (const [key, name] of requested) {
    if (!available.includes(name)) {
      picked.set(key, { kind: 'not-found', name, available });
      continue;
    }
    try {
      const one = await fetchSource({ ...spec, skill: name }, { index, fetchImpl: websiteFetch });
      cleanups.push(one.cleanup);
      picked.set(key, { kind: 'picked', pick: { dir: one.dir, upstreamSkill: name } });
    } catch (error) {
      picked.set(key, { kind: 'failed', error });
    }
  }
  return picked;
}

async function fromListing(
  spec: SourceSpec,
  requested: readonly Lookup[],
  cleanups: (() => void)[],
  whenUnnamed: 'only' | 'first',
): Promise<ListedSkills> {
  const listing = await fetchSourceListing(spec);
  cleanups.push(listing.cleanup);
  const dirs = discoverSkillDirs(listing.dir);
  if (dirs.length === 0) throw sourceProblem(404, 'No SKILL.md found in source.');
  const available = dirs.map((d) => d.name);
  const chosen = new Map<string, { readonly name: string; readonly dir: string }>();
  const picked = new Map<string, SkillSourcePicked>();
  for (const [key, name] of requested) {
    if (name === UNNAMED_SKILL) {
      const [first] = dirs;
      if (first === undefined) continue;
      if (dirs.length > 1 && whenUnnamed === 'only')
        throw sourceProblem(
          400,
          'Source has multiple skills; pass `skill` to choose one.',
          available.join(', '),
        );
      chosen.set(key, first);
      continue;
    }
    const found = chosenSkillDir(dirs, name);
    if (found) chosen.set(key, found);
    else picked.set(key, { kind: 'not-found', name, available });
  }
  return pickedFromListing(spec, listing, chosen, picked, cleanups);
}

async function fromUpdateListing(
  spec: SourceSpec,
  wanted: readonly SourceSkillWanted[],
  cleanups: (() => void)[],
): Promise<ListedSkills> {
  const listing = await fetchSourceListing(spec);
  cleanups.push(listing.cleanup);
  const dirs = discoverSkillDirs(listing.dir);
  const chosen = chooseReimportDirs(listing.dir, dirs, wanted, recordsSkillFolder(spec));
  const available = dirs.map((d) => d.name);
  const picked = new Map<string, SkillSourcePicked>(
    wanted.map((want) => [want.name, { kind: 'not-found', available }] as const),
  );
  return pickedFromListing(
    spec,
    listing,
    new Map(chosen.map((found) => [found.name, found] as const)),
    picked,
    cleanups,
  );
}

async function pickedFromListing(
  spec: SourceSpec,
  listing: FetchedListing,
  chosen: ReadonlyMap<string, { readonly dir: string; readonly folder?: RecordedFolderUpdate }>,
  picked: Map<string, SkillSourcePicked>,
  cleanups: (() => void)[],
): Promise<ListedSkills> {
  const folders = recordsSkillFolder(spec);
  const pickedDirs = [...new Set([...chosen.values()].map((found) => found.dir))];
  const content = await fetchPickedFolders(listing, pickedDirs);
  cleanups.push(content.cleanup);
  for (const [key, found] of chosen) {
    const folder = skillFolderWithin(listing.dir, found.dir);
    const at = pickedDirs.indexOf(found.dir);
    picked.set(key, {
      kind: 'picked',
      pick: {
        dir: content.dirs[at] ?? found.dir,
        upstreamSkill: basename(found.dir),
        ...(folders && folder !== '' ? { subpath: folder } : {}),
        ...(found.folder === undefined ? {} : { folder: found.folder }),
      },
    });
  }
  return { picked, root: listing.dir, ...(content.ref === undefined ? {} : { ref: content.ref }) };
}

function runAll(cleanups: (() => void)[]): void {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      cleanup();
    } catch (error) {
      log.warn(
        { event: 'skill-source.cleanup-failed', err: error },
        '[skill-sources] a fetched source could not be cleaned up',
      );
    }
  }
}

interface ListedSkills {
  readonly picked: Map<string, SkillSourcePicked>;
  readonly ref?: string;
  readonly root?: string;
}

async function openSource(
  source: string,
  names: readonly string[],
  fetchImpl: typeof fetch,
  websiteFetch: typeof fetch,
  fromSpec: (
    spec: SourceSpec,
    cleanups: (() => void)[],
    skillsSh: ResolvedSkillsShImportSource | null,
  ) => Promise<ListedSkills>,
  renamed?: string,
): Promise<OpenedSkillSource> {
  const scratch = await mkdtemp(join(tmpdir(), 'ok-skill-source-'));
  const cleanups: (() => void)[] = [() => tracedRmSync(scratch, { recursive: true, force: true })];
  const close = () => runAll(cleanups);
  try {
    const [first = UNNAMED_SKILL] = names;
    const resolve = (skill: string | undefined) =>
      resolveSkillsShImportSource(source, skill, { fetchImpl });
    const skillsSh = await resolve(first || undefined).catch((error: unknown) => {
      if (renamed === undefined) throw error;
      return resolve(renamed);
    });
    const resolved = skillsSh?.source ?? source;
    const publisher = skillsSh?.publisher ?? publisherFromSource(resolved);
    const marketplace = await fromMarketplace(
      source,
      names,
      fetchImpl,
      scratch,
      skillsSh ? { name: first, source: skillsSh } : undefined,
      websiteFetch,
    );
    const listed =
      'miss' in marketplace
        ? await acquireDirectly(marketplace.miss, () =>
            fromSpec(allowedSpec(skillsSh?.spec ?? parseSource(resolved)), cleanups, skillsSh),
          )
        : { picked: marketplace.picked, viaMarketplace: true as const };
    return {
      ...listed,
      ...(publisher === undefined ? {} : { publisher }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

function requestedNames(requested: readonly string[]): string[] {
  return requested.length === 0 ? [UNNAMED_SKILL] : [...new Set(requested)];
}

export function openSkillSource(
  source: string,
  requested: readonly string[],
  fetchImpl: typeof fetch = globalThis.fetch,
  whenUnnamed: 'only' | 'first' = 'only',
  websiteFetch: typeof fetch = fetchWebsiteSkill,
): Promise<OpenedSkillSource> {
  const names = requestedNames(requested);
  return openSource(source, names, fetchImpl, websiteFetch, async (spec, cleanups, skillsSh) => {
    const lookups = names.map(
      (name): Lookup => [name, name === UNNAMED_SKILL ? (skillsSh?.skill ?? name) : name],
    );
    return spec.kind === 'well-known' && lookups.every(([, name]) => name !== UNNAMED_SKILL)
      ? { picked: await fromWebsite(spec, lookups, cleanups, websiteFetch) }
      : fromListing(spec, lookups, cleanups, whenUnnamed);
  });
}

function upstreamOf(want: SourceSkillWanted): string {
  return want.recordedSkill === undefined || want.recordedSkill === ''
    ? want.name
    : want.recordedSkill;
}

async function openSkillUpdate(
  source: string,
  wanted: readonly SourceSkillWanted[],
  fetchImpl: typeof fetch,
  websiteFetch: typeof fetch,
): Promise<OpenedSkillSource> {
  const names = [...new Set(wanted.map(upstreamOf))];
  const [first] = names;
  const opened = await openSource(
    source,
    names,
    fetchImpl,
    websiteFetch,
    async (spec, cleanups) =>
      spec.kind === 'well-known'
        ? {
            picked: await fromWebsite(
              spec,
              wanted.map((want): Lookup => [want.name, upstreamOf(want)]),
              cleanups,
              websiteFetch,
            ),
          }
        : fromUpdateListing(spec, wanted, cleanups),
    first === undefined ? undefined : renamedSkillName(first),
  );
  if (opened.viaMarketplace !== true) return opened;
  return {
    ...opened,
    picked: new Map(
      wanted.map(
        (want) =>
          [want.name, opened.picked.get(upstreamOf(want)) ?? { kind: 'not-found' }] as const,
      ),
    ),
  };
}

async function discoverSkillSource(
  source: string,
  fetchImpl: typeof fetch,
  websiteFetch: typeof fetch,
): Promise<SkillDiscover['skills']> {
  const website = parseSkillsShWebsiteSource(source);
  let miss: unknown;
  try {
    return await discoverMarketplaceSkills(source, {
      registry: fetchImpl,
      website: { fetch: websiteFetch },
    });
  } catch (error) {
    if (!marketplaceMiss(error)) throw error;
    miss = error;
  }
  if (website)
    return (
      await discoverWellKnownSkills(`https://${website.hostname}`, { fetchImpl: websiteFetch })
    ).map(({ name, description }) => ({ name, description }));
  const spec = allowedSpec(parseSource(source));
  const listing = await acquireDirectly(miss, () => fetchCachedListing(spec));
  return discoverSkillDirs(listing.dir).map((d) => {
    const meta = readSkillDirMeta(d.dir);
    return { name: meta?.name ?? d.name, description: meta?.description ?? null };
  });
}

function noReadableSkill(): BrainOperationError {
  return new BrainOperationError({
    status: 422,
    type: 'urn:openknowledge:error:invalid-request',
    title: 'Source has no readable skill.',
  });
}

type SourceUse = 'import' | 'update';

function sourceSkill(pick: SkillSourcePick, use: SourceUse): SourceSkill {
  const oversize = acquiredBundleTooLarge(pick.dir);
  if (oversize) throw sourceProblem(400, 'Skill bundle exceeds import limits.', oversize);
  const parsed = parseSkillDir(pick.dir);
  if (!parsed)
    throw use === 'import'
      ? sourceProblem(404, 'SKILL.md unreadable in source.')
      : noReadableSkill();
  const limit = importedBundleLimitError(parsed);
  if (limit) throw sourceProblem(400, 'Skill bundle exceeds import limits.', limit);
  const encoder = new TextEncoder();
  const pack = packMarkerOf(parseFrontmatterRecord(parsed.skillMd) ?? {});
  return {
    name: parsed.name,
    description: parsed.description,
    skillMd: parsed.skillMd,
    body: stripFrontmatter(parsed.skillMd).body,
    ...(pack === undefined ? {} : { pack }),
    files: parsed.files.map((file) => ({
      path: file.relPath,
      bytes: file.bytes ?? encoder.encode(file.content ?? ''),
    })),
    contentHash: parsed.contentHash,
    upstreamSkill: pick.upstreamSkill,
    ...(pick.subpath === undefined ? {} : { subpath: pick.subpath }),
    ...(pick.folder === undefined ? {} : { folder: pick.folder }),
  };
}

function resultOf(picked: SkillSourcePicked | undefined, use: SourceUse): SourceSkillResult {
  if (picked === undefined) return { kind: 'not-found' };
  if (picked.kind !== 'picked') return picked;
  try {
    return { kind: 'skill', skill: sourceSkill(picked.pick, use) };
  } catch (error) {
    return { kind: 'failed', error };
  }
}

function acquiredFrom(
  opened: OpenedSkillSource,
  keys: readonly string[],
  use: SourceUse,
): AcquiredSourceSkills {
  try {
    return {
      ...(opened.ref === undefined ? {} : { ref: opened.ref }),
      ...(opened.publisher === undefined ? {} : { publisher: opened.publisher }),
      results: new Map(keys.map((key) => [key, resultOf(opened.picked.get(key), use)])),
    };
  } finally {
    opened.close();
  }
}

export function createLocalSkillSources(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  websiteFetch: typeof fetch = fetchWebsiteSkill,
): LocalSkillSources {
  return {
    async acquire(source, requested) {
      const opened = await openSkillSource(source, requested, fetchImpl, 'only', websiteFetch);
      return acquiredFrom(opened, requestedNames(requested), 'import');
    },
    async update(source, wanted) {
      const opened = await openSkillUpdate(source, wanted, fetchImpl, websiteFetch);
      return acquiredFrom(
        opened,
        wanted.map((want) => want.name),
        'update',
      );
    },
    discover: (source) => discoverSkillSource(source, fetchImpl, websiteFetch),
    async preview(source, name): Promise<SkillPreview> {
      const requested = name === undefined ? UNNAMED_SKILL : name;
      const opened = await openSkillSource(source, [requested], fetchImpl, 'first', websiteFetch);
      try {
        const result = resultOf(opened.picked.get(requested), 'import');
        if (result.kind === 'not-found')
          throw namedSkillMissing(result.name ?? requested, result.available, 'preview');
        if (result.kind === 'failed') throw result.error;
        const plugin = inspectPluginSource(source);
        const pluginBundle = opened.root === undefined ? null : inspectPluginBundleDir(opened.root);
        return {
          name: result.skill.name,
          description: result.skill.description,
          skillMd: result.skill.skillMd,
          files: result.skill.files.map((file) => ({
            relPath: file.path,
            content: isBinary(file.bytes) ? null : new TextDecoder().decode(file.bytes),
          })),
          ...(plugin === null ? {} : { plugin: { ...plugin } }),
          ...(pluginBundle === null
            ? {}
            : {
                pluginBundle: {
                  ...pluginBundle,
                  bundledSkills: [...pluginBundle.bundledSkills],
                  capabilities: { ...pluginBundle.capabilities },
                },
              }),
        };
      } finally {
        opened.close();
      }
    },
  };
}

export function createLocalSkillImports(options: {
  readonly contentDir: string;
  readonly fetch?: typeof fetch;
  readonly websiteFetch?: typeof fetch;
}): LocalSkillImports {
  return {
    sources: createLocalSkillSources(options.fetch, options.websiteFetch),
  };
}
