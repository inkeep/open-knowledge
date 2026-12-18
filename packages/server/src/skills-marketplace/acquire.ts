import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import {
  fetchWellKnownSkillFiles,
  isOpenKnowledgePluginsRepo,
  isRegistryShorthandSource,
  OPENKNOWLEDGE_PLUGINS_REPO,
  parseSkillsShPublisherPage,
  parseSkillsShWebsiteSource,
  parseSource,
  readWellKnownIndex,
  resolveSkillsShImportSource,
  SKILL_IMPORT_MAX_BUNDLE_FILES,
  SKILL_WELL_KNOWN_INDEX_MAX_BYTES,
  SkillFetchError,
  SkillNotFoundError,
  SkillRegistryUnreachableError,
  type SourceSpec,
} from '@inkeep/openknowledge-core';
import { z } from 'zod';

interface MarketplaceSkillFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface MarketplaceSkill {
  readonly name: string;
  readonly files: readonly MarketplaceSkillFile[];
}

export interface WebsiteSkillTransport {
  readonly fetch: typeof fetch;
}

export interface SkillFetchTransports {
  readonly registry: typeof fetch;
  readonly website: WebsiteSkillTransport;
  readonly signal?: AbortSignal | undefined;
}

function registryFetch(registry: typeof fetch, signal: AbortSignal | undefined): typeof fetch {
  if (!signal) return registry;
  return async (input, init) => {
    signal.throwIfAborted();
    return registry(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    });
  };
}

export class SourceNotAvailableError extends Error {}

type DiscoveredSkill = {
  name: string;
  description: string | null;
  installs?: number | null;
};

const INTERNAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

export function assertPublicHost(origin: string): void {
  let hostname: string;
  try {
    hostname = new URL(origin).hostname.toLowerCase();
  } catch {
    throw new SourceNotAvailableError(`Not a website address: ${origin}`);
  }
  if (
    !hostname.includes('.') ||
    hostname.startsWith('[') ||
    /^[\d.]+$/.test(hostname) ||
    INTERNAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  )
    throw new SourceNotAvailableError(
      `Website skill sources must be public hosts; ${hostname} is not one.`,
    );
}

function unreachable(error: unknown, what: string): unknown {
  if (error instanceof SkillFetchError) return error;
  return new SkillRegistryUnreachableError(
    `${what} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

async function readPublicWellKnownIndex(origin: string, { website, signal }: SkillFetchTransports) {
  assertPublicHost(origin);
  return readWellKnownIndex(origin, {
    fetchImpl: sizeLimitedFetch(website.fetch, {
      fileBytes: SKILL_WELL_KNOWN_INDEX_MAX_BYTES,
      totalBytes: Number.POSITIVE_INFINITY,
    }),
    timeoutMs: TIMEOUT_MS,
    signal,
  });
}

async function release(body: ReadableStream<Uint8Array> | null): Promise<void> {
  await body?.cancel().catch(() => undefined);
}

function upstreamFailed(status: number): boolean {
  return status >= 500 || status === 429;
}

const GITHUB_REPO = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?$/;
const TIMEOUT_MS = 15_000;

function subpathSkillName(subpath: string | undefined): string | undefined {
  return subpath
    ?.replace(/^\/+|\/+$/g, '')
    .split('/')
    .pop();
}

async function resolveSpec(
  source: string,
  skill: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{ readonly spec: SourceSpec; readonly skill: string | undefined }> {
  const resolved = await resolveSkillsShImportSource(source, skill, {
    fetchImpl,
    timeoutMs: TIMEOUT_MS,
  });
  if (resolved) return { spec: resolved.spec, skill: resolved.skill };
  if (!isRegistryShorthandSource(source))
    throw new SourceNotAvailableError(
      'Only skills.sh sources and owner/repo shorthands can be imported in this workspace; git URLs and local paths are not available.',
    );
  const spec = parseSource(source);
  if (!spec) throw new SkillFetchError(`Unrecognized skill source: ${source}`);
  return { spec, skill };
}

interface SkillSizeLimits {
  readonly fileBytes: number;
  readonly totalBytes: number;
}

function fileTooLarge(limits: SkillSizeLimits, path: string): SkillFetchError {
  return new SkillFetchError(`Skill file exceeds ${limits.fileBytes} bytes: ${path}`);
}

function bundleTooLarge(limits: SkillSizeLimits): SkillFetchError {
  return new SkillFetchError(`Skill bundle exceeds ${limits.totalBytes} bytes.`);
}

function sizeLimitedFetch(fetchImpl: typeof fetch, limits: SkillSizeLimits): typeof fetch {
  let total = 0;
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.ok || !response.body) return response;
    const url = input instanceof Request ? input.url : String(input);
    if (Number(response.headers.get('content-length')) > limits.fileBytes) {
      await release(response.body);
      throw fileTooLarge(limits, url);
    }
    let read = 0;
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          read += chunk.byteLength;
          total += chunk.byteLength;
          if (read > limits.fileBytes) controller.error(fileTooLarge(limits, url));
          else if (total > limits.totalBytes) controller.error(bundleTooLarge(limits));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function gitHubRepo(url: string): { readonly owner: string; readonly repo: string } {
  const match = GITHUB_REPO.exec(url);
  if (!match)
    throw new SourceNotAvailableError(
      `Only GitHub-hosted marketplace skills can be imported in this workspace: ${url}`,
    );
  const [, owner = '', repo = ''] = match;
  return { owner, repo };
}

async function skillsShListing(
  owner: string,
  repo: string,
  fetchImpl: typeof fetch,
): Promise<DiscoveredSkill[]> {
  const source = `${owner}/${repo}`;
  const response = await fetchImpl(`https://www.skills.sh/${source}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw unreachable(error, 'skills.sh');
  });
  if (upstreamFailed(response.status))
    throw new SkillRegistryUnreachableError(`skills.sh answered HTTP ${response.status}`);
  if (response.status === 404)
    throw new SkillNotFoundError(`skills.sh has no listing for ${source}`);
  if (!response.ok)
    throw new SkillFetchError(`skills.sh answered HTTP ${response.status} for ${source}`);
  const page = await response.text().catch((error: unknown) => {
    throw unreachable(error, 'skills.sh');
  });
  return parseSkillsShPublisherPage(page, source).map((skill) => ({
    name: skill.name,
    description: skill.description || null,
    installs: skill.installs,
  }));
}

const PLUGINS_MARKETPLACE_URL = `https://raw.githubusercontent.com/${OPENKNOWLEDGE_PLUGINS_REPO}/HEAD/.claude-plugin/marketplace.json`;

const PluginsMarketplaceSchema = z.object({
  plugins: z.array(
    z.object({
      source: z.unknown().optional(),
      description: z.string().optional(),
      skills: z.array(z.string()).optional(),
    }),
  ),
});

async function pluginsMarketplaceListing(
  fetchImpl: typeof fetch,
): Promise<{ readonly name: string; readonly description: string | null }[]> {
  const response = await fetchImpl(PLUGINS_MARKETPLACE_URL, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw unreachable(error, 'GitHub');
  });
  if (upstreamFailed(response.status))
    throw new SkillRegistryUnreachableError(`GitHub answered HTTP ${response.status}`);
  if (!response.ok)
    throw new SkillFetchError(`${OPENKNOWLEDGE_PLUGINS_REPO} has no plugin marketplace`);
  const text = await response.text().catch((error: unknown) => {
    throw unreachable(error, 'GitHub');
  });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const parsed = PluginsMarketplaceSchema.safeParse(body);
  if (!parsed.success)
    throw new SkillFetchError(`${OPENKNOWLEDGE_PLUGINS_REPO} has a malformed plugin marketplace`);
  return parsed.data.plugins.flatMap((plugin) =>
    typeof plugin.source === 'string' && plugin.source.startsWith('./')
      ? (plugin.skills ?? [])
          .filter((path) => path.startsWith('./'))
          .map((path) => ({
            name: path.replace(/\/+$/, '').split('/').pop() ?? path,
            description: plugin.description || null,
          }))
      : [],
  );
}

function importDestination(path: string): string {
  return posix.normalize(path.split('\\').join('/'));
}

async function fetchSkillsShSkill(
  url: string,
  subpath: string | undefined,
  skill: string | undefined,
  fetchImpl: typeof fetch,
  limits: SkillSizeLimits,
): Promise<MarketplaceSkill> {
  const { owner, repo } = gitHubRepo(url);
  let name = skill ?? subpathSkillName(subpath);
  if (!name) {
    const listed = await skillsShListing(owner, repo, fetchImpl);
    const [only] = listed;
    if (only === undefined) throw new SkillNotFoundError(`No skill in ${owner}/${repo}`);
    if (listed.length > 1)
      throw new SkillFetchError(
        `${owner}/${repo} holds several skills; pass skill: ${listed.map((entry) => entry.name).join(', ')}`,
      );
    name = only.name;
  }
  const response = await sizeLimitedFetch(fetchImpl, {
    fileBytes: limits.totalBytes * 2,
    totalBytes: Number.POSITIVE_INFINITY,
  })(
    `https://skills.sh/api/download/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(name)}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  ).catch((error: unknown) => {
    throw error instanceof SkillFetchError
      ? bundleTooLarge(limits)
      : unreachable(error, 'skills.sh');
  });
  if (!response.ok) await release(response.body);
  if (response.status === 404) throw new SkillNotFoundError(`No skill ${name} in ${owner}/${repo}`);
  if (upstreamFailed(response.status))
    throw new SkillRegistryUnreachableError(
      `skills.sh download for ${owner}/${repo}/${name} returned HTTP ${response.status}`,
    );
  if (!response.ok)
    throw new SkillFetchError(
      `skills.sh download for ${owner}/${repo}/${name} returned HTTP ${response.status}`,
    );
  const malformed = () =>
    new SkillFetchError(`skills.sh returned a malformed bundle for ${owner}/${repo}/${name}`);
  const body: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw malformed();
    if (error instanceof SkillFetchError) throw bundleTooLarge(limits);
    throw new SkillRegistryUnreachableError(
      `skills.sh stopped sending the download for ${owner}/${repo}/${name}.`,
      { cause: error },
    );
  });
  if (!body || typeof body !== 'object' || !('files' in body) || !Array.isArray(body.files))
    throw malformed();
  const entries: unknown[] = body.files;
  if (entries.length > SKILL_IMPORT_MAX_BUNDLE_FILES)
    throw new SkillFetchError(`Skill bundle has more than ${SKILL_IMPORT_MAX_BUNDLE_FILES} files.`);
  const encoder = new TextEncoder();
  let total = 0;
  const files: MarketplaceSkillFile[] = [];
  const paths = new Set<string>();
  for (const [index, file] of entries.entries()) {
    if (
      !file ||
      typeof file !== 'object' ||
      !('path' in file) ||
      typeof file.path !== 'string' ||
      paths.has(importDestination(file.path)) ||
      !('contents' in file) ||
      typeof file.contents !== 'string'
    )
      throw malformed();
    paths.add(importDestination(file.path));
    const size = Buffer.byteLength(file.contents);
    if (size > limits.fileBytes) throw fileTooLarge(limits, file.path);
    total += size;
    if (total > limits.totalBytes) throw bundleTooLarge(limits);
    files.push({ path: file.path, bytes: encoder.encode(file.contents) });
    entries[index] = undefined;
  }
  return { name, files };
}

export async function acquireMarketplaceSkill(
  source: string,
  skill: string | undefined,
  transports: SkillFetchTransports,
  limits: SkillSizeLimits,
  resolvedSource?: { readonly spec: SourceSpec; readonly skill: string | undefined },
): Promise<MarketplaceSkill> {
  const fetchImpl = registryFetch(transports.registry, transports.signal);
  const resolved = resolvedSource ?? (await resolveSpec(source, skill, fetchImpl));
  const { spec } = resolved;
  if (spec.kind === 'well-known') {
    const index = await readPublicWellKnownIndex(spec.origin, transports);
    const acquired = await fetchWellKnownSkillFiles(spec, {
      fetchImpl: sizeLimitedFetch(transports.website.fetch, limits),
      timeoutMs: TIMEOUT_MS,
      signal: transports.signal,
      index,
    });
    if (acquired.files.length > SKILL_IMPORT_MAX_BUNDLE_FILES)
      throw new SkillFetchError(
        `Skill bundle has more than ${SKILL_IMPORT_MAX_BUNDLE_FILES} files.`,
      );
    return acquired;
  }
  if (spec.kind === 'git')
    return fetchSkillsShSkill(spec.url, spec.subpath, resolved.skill, fetchImpl, limits);
  throw new SourceNotAvailableError('Local skill sources are not available in this workspace.');
}

export async function readWithListing<T, L>(options: {
  readonly signal: AbortSignal | undefined;
  readonly read: () => Promise<T>;
  readonly listing: (signal: AbortSignal) => Promise<L>;
}) {
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const listed = options.listing(signal);
  const content = options.read().catch((error: unknown) => {
    stop.abort();
    throw error;
  });
  const [primary, detail] = await Promise.allSettled([content, listed]);
  if (primary.status === 'rejected') throw primary.reason;
  if (detail.status === 'rejected') throw detail.reason;
  return { content: primary.value, listing: detail.value };
}

async function pluginsListingWithInstalls(
  owner: string,
  repo: string,
  transports: SkillFetchTransports,
): Promise<DiscoveredSkill[]> {
  const { content: marketplace, listing } = await readWithListing({
    signal: transports.signal,
    read: () => pluginsMarketplaceListing(registryFetch(transports.registry, transports.signal)),
    listing: (signal) =>
      skillsShListing(owner, repo, registryFetch(transports.registry, signal)).catch(
        (error: unknown): DiscoveredSkill[] => {
          if (error instanceof SkillNotFoundError) return [];
          throw error;
        },
      ),
  });
  const installs = new Map(listing.map((skill) => [skill.name, skill.installs ?? null]));
  return marketplace.map((skill) => ({
    ...skill,
    installs: installs.get(skill.name) ?? null,
  }));
}

type DiscoveryCatalog =
  | { readonly kind: 'site'; readonly hostname: string }
  | {
      readonly kind: 'github';
      readonly owner: string;
      readonly repo: string;
      readonly subpath: string | undefined;
    };

function discoveryCatalog(source: string): DiscoveryCatalog {
  const website = parseSkillsShWebsiteSource(source);
  if (website) return { kind: 'site', hostname: website.hostname };
  const spec = isRegistryShorthandSource(source) ? parseSource(source) : null;
  if (spec?.kind !== 'git')
    throw new SourceNotAvailableError(
      'Only skills.sh sources and owner/repo shorthands can be browsed in this workspace; git URLs and local paths are not available.',
    );
  return { kind: 'github', ...gitHubRepo(spec.url), subpath: spec.subpath };
}

interface DiscoveredCatalog {
  readonly source: string;
  readonly skills: DiscoveredSkill[];
}

export async function discoverMarketplaceCatalog(
  source: string,
  transports: SkillFetchTransports,
): Promise<DiscoveredCatalog> {
  const catalog = discoveryCatalog(source);
  if (catalog.kind === 'site') {
    const index = await readPublicWellKnownIndex(`https://${catalog.hostname}`, transports);
    return {
      source: catalog.hostname,
      skills: index.skills.map(({ name, description }) => ({
        name,
        description: description || null,
      })),
    };
  }
  const { owner, repo } = catalog;
  const plugins = isOpenKnowledgePluginsRepo(`${owner}/${repo}`);
  const listed = plugins
    ? await pluginsListingWithInstalls(owner, repo, transports)
    : await skillsShListing(owner, repo, registryFetch(transports.registry, transports.signal));
  const within = subpathSkillName(catalog.subpath);
  return {
    source: plugins ? OPENKNOWLEDGE_PLUGINS_REPO : `${owner}/${repo}`,
    skills: within ? listed.filter((skill) => skill.name === within) : listed,
  };
}

export async function discoverMarketplaceSkills(
  source: string,
  transports: SkillFetchTransports,
): Promise<DiscoveredSkill[]> {
  return (await discoverMarketplaceCatalog(source, transports)).skills;
}

export function decodeTextOrNull(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function isBinary(bytes: Uint8Array): boolean {
  return decodeTextOrNull(bytes) === null;
}
