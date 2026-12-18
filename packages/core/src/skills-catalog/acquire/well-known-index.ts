import {
  SKILL_IMPORT_MAX_BUNDLE_FILES,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_IMPORT_MAX_TOTAL_BYTES,
  SKILL_WELL_KNOWN_INDEX_MAX_BYTES,
} from '../import-limits.ts';
import { SkillFetchError, SkillNotFoundError, WebsiteSkillPolicyError } from './errors.ts';

const INDEX_CANDIDATES = [
  '/.well-known/agent-skills/index.json',
  '/.well-known/skills/index.json',
] as const;
const SITE_FILE_CONCURRENCY = 8;

export interface WellKnownSourceSpec {
  readonly kind: 'well-known';
  readonly origin: string;
  readonly skill: string;
}

interface LegacySkillEntry {
  readonly name: string;
  readonly description: string;
  readonly files: readonly string[];
}

export interface WellKnownIndex {
  readonly basePath: string;
  readonly skills: readonly LegacySkillEntry[];
}

export interface WellKnownFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
  readonly index?: WellKnownIndex;
}

export interface WellKnownSkillSummary {
  readonly name: string;
  readonly description: string;
}

const MAX_REDIRECTS = 5;

async function fetchWithinOrigin(
  fetchImpl: typeof fetch,
  url: string,
  origin: string,
  init: RequestInit,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    init.signal?.throwIfAborted();
    const response = await fetchImpl(current, { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) return response;

    const location = response.headers.get('location');
    if (location === null || location === '') {
      throw new SkillFetchError(`Website skill redirect carried no location: ${current}`);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new SkillFetchError(`Website skill redirect target is not a URL: ${location}`);
    }
    if (next.protocol !== 'https:' || next.origin !== origin) {
      throw new SkillFetchError(`Website skill redirect left the origin (${origin}): ${next.href}`);
    }
    current = next.href;
  }
  throw new SkillFetchError(`Website skill fetch exceeded ${MAX_REDIRECTS} redirects: ${url}`);
}

function normalizedOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SkillFetchError(`Invalid website skill origin: ${raw}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new SkillFetchError(`Website skill origins must be credential-free HTTPS URLs: ${raw}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new SkillFetchError(
      `Website skill origins cannot include a path, query, or fragment: ${raw}`,
    );
  }
  return url.origin;
}

function validPath(path: string): boolean {
  if (!path || path.includes('\\') || path.includes('\0') || path.startsWith('/')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function parseLegacyIndex(value: unknown): LegacySkillEntry[] | null {
  if (!value || typeof value !== 'object') return null;
  const skills = (value as { skills?: unknown }).skills;
  if (!Array.isArray(skills)) return null;

  const parsed: LegacySkillEntry[] = [];
  for (const candidate of skills) {
    if (!candidate || typeof candidate !== 'object') return null;
    const { name, description, files } = candidate as Record<string, unknown>;
    if (
      typeof name !== 'string' ||
      !validPath(name) ||
      name.includes('/') ||
      (description !== undefined && typeof description !== 'string') ||
      !Array.isArray(files) ||
      files.length === 0 ||
      files.length > SKILL_IMPORT_MAX_BUNDLE_FILES + 1 ||
      !files.every((file): file is string => typeof file === 'string' && validPath(file)) ||
      new Set(files).size !== files.length ||
      !files.includes('SKILL.md')
    ) {
      return null;
    }
    parsed.push({ name, description: description ?? '', files });
  }
  return parsed;
}

function childUrl(origin: string, basePath: string, skill: string, file: string): string {
  const path = [skill, ...file.split('/')].map(encodeURIComponent).join('/');
  return new URL(`${basePath}/${path}`, origin).href;
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  tooLarge: string,
  consumeBytes?: (count: number) => void,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new SkillFetchError(tooLarge);
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) throw new SkillFetchError(tooLarge);
      consumeBytes?.(value.byteLength);
      chunks.push(value);
    }
    return Buffer.concat(chunks, byteLength);
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

async function readIndex(
  origin: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ basePath: string; skills: LegacySkillEntry[] }> {
  const failures: string[] = [];
  let missing = 0;
  for (const indexPath of INDEX_CANDIDATES) {
    signal?.throwIfAborted();
    const indexUrl = new URL(indexPath, origin).href;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetchWithinOrigin(fetchImpl, indexUrl, origin, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      signal?.throwIfAborted();
      if (!response.ok) {
        if (response.status === 404) missing++;
        failures.push(`${indexPath}: HTTP ${response.status}`);
        continue;
      }
      const bytes = await readBoundedBody(
        response,
        SKILL_WELL_KNOWN_INDEX_MAX_BYTES,
        `index exceeds ${SKILL_WELL_KNOWN_INDEX_MAX_BYTES} bytes`,
      );
      signal?.throwIfAborted();
      const raw = new TextDecoder().decode(bytes);
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        failures.push(`${indexPath}: response is not JSON`);
        continue;
      }
      const skills = parseLegacyIndex(value);
      if (!skills) {
        failures.push(`${indexPath}: unsupported or malformed index`);
        continue;
      }
      return { basePath: indexPath.slice(0, -'/index.json'.length), skills };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof WebsiteSkillPolicyError) throw error;
      failures.push(`${indexPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw missing === INDEX_CANDIDATES.length
    ? new SkillNotFoundError(`No usable website skill index at ${origin} (${failures.join('; ')})`)
    : new SkillFetchError(`No usable website skill index at ${origin} (${failures.join('; ')})`);
}

export async function discoverWellKnownSkills(
  rawOrigin: string,
  opts: WellKnownFetchOptions = {},
): Promise<WellKnownSkillSummary[]> {
  const { skills } = opts.index ?? (await readWellKnownIndex(rawOrigin, opts));
  return skills.map(({ name, description }) => ({ name, description }));
}

export async function readWellKnownIndex(
  rawOrigin: string,
  opts: WellKnownFetchOptions = {},
): Promise<WellKnownIndex> {
  const origin = normalizedOrigin(rawOrigin);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new SkillFetchError('No fetch implementation available.');
  return readIndex(origin, fetchImpl, opts.timeoutMs ?? 15_000, opts.signal);
}

export interface FetchedWellKnownFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export async function fetchWellKnownSkillFiles(
  spec: WellKnownSourceSpec,
  opts: WellKnownFetchOptions = {},
): Promise<{ readonly name: string; readonly files: FetchedWellKnownFile[] }> {
  if (!validPath(spec.skill) || spec.skill.includes('/')) {
    throw new SkillFetchError(`Invalid website skill name: ${spec.skill}`);
  }
  const origin = normalizedOrigin(spec.origin);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new SkillFetchError('No fetch implementation available.');
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const { basePath, skills } =
    opts.index ?? (await readIndex(origin, fetchImpl, timeoutMs, opts.signal));
  const entry = skills.find((candidate) => candidate.name === spec.skill);
  if (!entry) {
    throw new SkillNotFoundError(`Website skill index does not contain ${spec.skill}`);
  }
  let totalBytes = 0;
  const files: FetchedWellKnownFile[] = [];
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  try {
    const pending = [...entry.files];
    const fetchOne = async (file: string): Promise<void> => {
      const url = childUrl(origin, basePath, entry.name, file);
      const response = await fetchWithinOrigin(fetchImpl, url, origin, {
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
      });
      if (!response.ok) {
        throw new SkillFetchError(`Website skill file returned HTTP ${response.status}: ${file}`);
      }
      const bytes = await readBoundedBody(
        response,
        SKILL_IMPORT_MAX_FILE_BYTES,
        `Website skill file exceeds ${SKILL_IMPORT_MAX_FILE_BYTES} bytes: ${file}`,
        (count) => {
          totalBytes += count;
          if (totalBytes > SKILL_IMPORT_MAX_TOTAL_BYTES) {
            throw new SkillFetchError(
              `Website skill bundle exceeds ${SKILL_IMPORT_MAX_TOTAL_BYTES} bytes.`,
            );
          }
        },
      );
      files.push({ path: file, bytes });
    };
    const worker = async (): Promise<void> => {
      try {
        for (let file = pending.shift(); file !== undefined; file = pending.shift()) {
          signal.throwIfAborted();
          await fetchOne(file);
        }
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    };
    await Promise.allSettled(
      Array.from({ length: Math.min(SITE_FILE_CONCURRENCY, pending.length) }, worker),
    );
    signal.throwIfAborted();
    return { name: entry.name, files };
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof SkillFetchError) throw error;
    throw new SkillFetchError(
      `Could not fetch website skill ${spec.skill}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
