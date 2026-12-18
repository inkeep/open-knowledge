import {
  isDisallowedContentControl,
  parseFrontmatterRecord,
  parseGitHubRepoSearch,
  parseOpenGraph,
  parseSkillsShLeaderboard,
  parseSkillsShSearch,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_SERVE_MAX_BYTES,
  type SkillDetailSchema,
  type SkillDiscover,
  SkillFetchError,
  SkillNotFoundError,
  type SkillPreview,
  SkillRegistryUnreachableError,
  type SkillSearchResult,
  SkillSubpathNotFoundError,
  type SkillsSearchSuccessSchema,
  skillsShSkillLinks,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core';
import type { z } from 'zod';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  acquireMarketplaceSkill,
  decodeTextOrNull,
  discoverMarketplaceSkills,
  type MarketplaceSkill,
  type SkillFetchTransports,
  SourceNotAvailableError,
} from '../skills-marketplace/acquire.ts';
import type { LocalSkillSources } from './local-skill-sources.ts';

type SkillsSearchAnswer = z.input<typeof SkillsSearchSuccessSchema>;
type SkillDetailAnswer = z.input<typeof SkillDetailSchema>;

const TIMEOUT_MS = 8_000;
const REGISTRY_PAGE_MAX_BYTES = 4 * 1024 * 1024;

export async function acquireStudioSkill(
  transports: SkillFetchTransports,
  source: string,
  skill: string | undefined,
  maxBytes = SKILL_SERVE_MAX_BYTES,
): Promise<MarketplaceSkill> {
  try {
    return await acquireMarketplaceSkill(source, skill, transports, {
      fileBytes: Math.min(SKILL_IMPORT_MAX_FILE_BYTES, maxBytes),
      totalBytes: maxBytes,
    });
  } catch (error) {
    throw skillSourceProblem(error);
  }
}

export function registryUnreachable(message: string, cause?: unknown) {
  return new BrainOperationError(
    { status: 503, type: 'urn:openknowledge:error:registry-unreachable', title: message },
    cause === undefined ? undefined : { cause },
  );
}

export function skillSourceProblem(error: unknown): unknown {
  if (error instanceof SourceNotAvailableError || error instanceof WebsiteSkillPolicyError)
    return operationProblem(400, 'url-not-allowed', error.message);
  if (error instanceof SkillNotFoundError || error instanceof SkillSubpathNotFoundError)
    return operationProblem(404, 'not-found', error.message);
  if (error instanceof SkillRegistryUnreachableError)
    return registryUnreachable(error.message, error);
  if (error instanceof SkillFetchError)
    return operationProblem(400, 'invalid-request', error.message);
  return error;
}

async function registryPage(
  fetchImpl: typeof fetch,
  url: string,
  options: {
    readonly headers?: Record<string, string>;
    readonly redirect?: RequestRedirect;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<string | undefined> {
  const signal = registrySignal(options.signal);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { 'user-agent': 'openknowledge (+skills discovery)', ...options.headers },
      signal,
      redirect: options.redirect ?? 'manual',
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw registryUnreachable('skills.sh could not be reached.', error);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    options.signal?.throwIfAborted();
    if (response.status >= 500 || response.status === 429)
      throw registryUnreachable(`skills.sh answered HTTP ${response.status}.`);
    return undefined;
  }
  if (!response.body) return '';
  try {
    if (Number(response.headers.get('content-length')) > REGISTRY_PAGE_MAX_BYTES) {
      await response.body.cancel();
      throw new RangeError('Registry page is too large.');
    }
    let bytes = 0;
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > REGISTRY_PAGE_MAX_BYTES) throw new RangeError('Registry page is too large.');
          controller.enqueue(chunk);
        },
      }),
      { signal },
    );
    return await new Response(counted).text();
  } catch (error) {
    options.signal?.throwIfAborted();
    throw registryUnreachable('skills.sh stopped answering.', error);
  }
}

function required(value: string | undefined, message: string): string {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') throw operationProblem(400, 'invalid-request', message);
  return trimmed;
}

function registrySignal(signal: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

export async function searchMarketplaceSkills(
  fetchImpl: typeof fetch,
  q: string | undefined,
  limit = 30,
  signal?: AbortSignal,
): Promise<SkillsSearchAnswer> {
  const query = q?.trim() ?? '';
  if (query.length < 2)
    throw operationProblem(400, 'invalid-request', 'Search query must be at least 2 characters.');
  let response: Response;
  try {
    response = await fetchImpl(
      `https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
      { signal: registrySignal(signal) },
    );
  } catch (error) {
    throw registryUnreachable('skills.sh search is unavailable.', error);
  }
  if (!response.ok) throw registryUnreachable(`skills.sh search returned HTTP ${response.status}.`);
  const body: unknown = await response.json().catch(() => undefined);
  if (!Array.isArray((body as { skills?: unknown } | undefined)?.skills))
    throw registryUnreachable('skills.sh search returned an unreadable answer.');
  return {
    items: parseSkillsShSearch(body).slice(0, limit),
    backend: 'skills.sh',
    degraded: false,
  };
}

type GitHubTopicSearch =
  | { readonly ok: true; readonly results: SkillSearchResult[] }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly status?: number;
      readonly cause?: unknown;
    };

async function gitHubTopicSearch(
  fetchImpl: typeof fetch,
  query: string,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<GitHubTopicSearch> {
  const topicQuery = encodeURIComponent(`${query} topic:agent-skills`);
  let response: Response;
  try {
    response = await fetchImpl(
      `https://api.github.com/search/repositories?q=${topicQuery}&per_page=${limit}`,
      {
        headers: { Accept: 'application/vnd.github+json' },
        signal: registrySignal(signal),
      },
    );
  } catch (cause) {
    return { ok: false, detail: 'GitHub fallback request failed.', cause };
  }
  if (!response.ok)
    return {
      ok: false,
      detail: `GitHub fallback returned ${response.status}.`,
      status: response.status,
    };
  try {
    return { ok: true, results: parseGitHubRepoSearch(await response.json()).slice(0, limit) };
  } catch (cause) {
    return { ok: false, detail: 'GitHub fallback returned an unreadable answer.', cause };
  }
}

export async function searchMarketplaceSkillsWithGitHubFallback(
  fetchImpl: typeof fetch,
  q: string | undefined,
  limit = 30,
  exhausted: 'internal' | 'registry-unreachable' = 'internal',
  signal?: AbortSignal,
): Promise<SkillsSearchAnswer> {
  try {
    return await searchMarketplaceSkills(fetchImpl, q, limit, signal);
  } catch (error) {
    if (
      !(error instanceof BrainOperationError) ||
      error.problem.type !== 'urn:openknowledge:error:registry-unreachable' ||
      signal?.aborted === true
    )
      throw error;
    const log = getLogger('skills-search');
    log.warn({ err: error }, 'skills.sh search failed, falling back to GitHub topic search');
    const fallback = await gitHubTopicSearch(fetchImpl, q?.trim() ?? '', limit, signal);
    if (fallback.ok) return { items: fallback.results, backend: 'github_fallback', degraded: true };
    if (signal?.aborted) throw error;
    log.warn(
      {
        ...(fallback.status === undefined ? {} : { status: fallback.status }),
        ...(fallback.cause === undefined ? {} : { err: fallback.cause }),
        detail: fallback.detail,
      },
      'GitHub skill search fallback failed',
    );
    if (exhausted === 'registry-unreachable') throw error;
    throw new BrainOperationError(
      {
        status: 502,
        type: 'urn:openknowledge:error:internal',
        title: 'Skill discovery is temporarily unavailable.',
        options: { detail: fallback.detail },
      },
      { cause: fallback.cause ?? error },
    );
  }
}

export async function popularMarketplaceSkills(
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SkillsSearchAnswer> {
  const page = await registryPage(fetchImpl, 'https://www.skills.sh/', {
    headers: { RSC: '1' },
    signal,
  });
  const results = page === undefined ? [] : parseSkillsShLeaderboard(page);
  return { items: results, backend: 'skills.sh', degraded: results.length === 0 };
}

export async function marketplaceSkillDetail(
  fetchImpl: typeof fetch,
  query: { readonly source?: string; readonly name?: string },
  options: { readonly bestEffort?: boolean; readonly signal?: AbortSignal | undefined } = {},
): Promise<SkillDetailAnswer> {
  const source = required(query.source, 'source and name are required.');
  const name = required(query.name, 'source and name are required.');
  const links = skillsShSkillLinks(source, name);
  if (!links) throw operationProblem(400, 'invalid-request', 'Unrecognized skill source.');
  const page = await registryPage(fetchImpl, links.listingUrl, {
    redirect: 'follow',
    signal: options.signal,
  }).catch((error: unknown) => {
    if (
      options.bestEffort &&
      error instanceof BrainOperationError &&
      error.problem.type === 'urn:openknowledge:error:registry-unreachable'
    )
      return undefined;
    throw error;
  });
  const og = page === undefined ? {} : parseOpenGraph(page);
  return {
    title: og.title ?? name,
    description: og.description ?? '',
    image: og.image ?? null,
    listingUrl: page === undefined ? null : links.listingUrl,
    sourceKind: links.sourceKind,
    sourceUrl: links.sourceUrl,
  };
}

function decodePreviewCompanion(bytes: Uint8Array): string | null {
  const text = decodeTextOrNull(bytes);
  if (text === null) return text;
  let controlBytes = 0;
  for (const byte of bytes) {
    if (
      byte <= 0x1f &&
      byte !== 0x09 &&
      byte !== 0x0a &&
      byte !== 0x0c &&
      byte !== 0x0d &&
      byte !== 0x1b
    )
      controlBytes++;
  }
  return controlBytes * 10 > bytes.byteLength * 3 ? null : text;
}

export async function previewMarketplaceSkill(
  transports: SkillFetchTransports,
  query: { readonly source?: string; readonly name?: string },
  local?: LocalSkillSources,
): Promise<SkillPreview> {
  const source = required(query.source, 'source is required.');
  if (local !== undefined) {
    try {
      return await local.preview(source, query.name?.trim() || undefined);
    } catch (error) {
      throw skillSourceProblem(error);
    }
  }
  const skill = await acquireStudioSkill(
    transports,
    source,
    query.name?.trim() || undefined,
    SKILL_SERVE_MAX_BYTES,
  );
  const skillMdFile = skill.files.find((file) => file.path === 'SKILL.md');
  if (!skillMdFile) throw operationProblem(404, 'not-found', 'No SKILL.md found in source.');
  const skillMd = decodeTextOrNull(skillMdFile.bytes);
  if (skillMd === null)
    throw operationProblem(400, 'not-text', 'SKILL.md must be UTF-8 text without NUL bytes.');
  for (let offset = 0; offset < skillMd.length; offset++) {
    if (isDisallowedContentControl(skillMd.charCodeAt(offset)))
      throw operationProblem(
        400,
        'invalid-markdown-content',
        'SKILL.md contains a disallowed control character.',
      );
  }
  const frontmatter = parseFrontmatterRecord(skillMd) ?? {};
  return {
    name: typeof frontmatter.name === 'string' ? frontmatter.name : skill.name,
    description: typeof frontmatter.description === 'string' ? frontmatter.description : null,
    skillMd,
    files: skill.files
      .filter((file) => file !== skillMdFile)
      .map((file) => ({
        relPath: file.path,
        content: decodePreviewCompanion(file.bytes),
      })),
  };
}

export async function discoverMarketplaceSource(
  transports: SkillFetchTransports,
  rawSource: string | undefined,
  local?: LocalSkillSources,
): Promise<SkillDiscover> {
  const source = required(rawSource, 'source is required.');
  try {
    const found = await (local?.discover(source) ?? discoverMarketplaceSkills(source, transports));
    return { skills: found.map(({ name, description }) => ({ name, description })) };
  } catch (error) {
    throw skillSourceProblem(error);
  }
}
