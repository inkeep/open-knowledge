import { readFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import {
  ACP_AGENT_EDITOR_ID_MAP,
  ACP_FEATURED_AGENT_IDS,
  type EditorId,
} from '@inkeep/openknowledge-core';
import { acpRegistryAgentName } from '@inkeep/openknowledge-core/agent-registry';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  atomicWriteFile,
  isInsideTestSandbox,
  openKnowledgeAgentsDir,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { tracedAtomicFs, tracedMkdir } from '../fs-traced.ts';
import type { PinoLogger } from '../logger.ts';
import { envProxyDispatcher } from './env-proxy.ts';

const ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export const FEATURED_AGENT_IDS: readonly string[] = ACP_FEATURED_AGENT_IDS;

export const ACP_AGENT_EDITOR_IDS: { readonly [agentId: string]: EditorId | undefined } =
  ACP_AGENT_EDITOR_ID_MAP;

export interface RegistryBinaryTarget {
  archive: string;
  sha256?: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
}

interface RegistryPackageDistribution {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

interface RegistryDistribution {
  npx?: RegistryPackageDistribution;
  uvx?: RegistryPackageDistribution;
  binary?: Record<string, RegistryBinaryTarget>;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description?: string;
  repository?: string;
  website?: string;
  authors?: string[];
  license?: string;
  icon?: string;
  distribution: RegistryDistribution;
}

export interface TestAgentEntry {
  id: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface CatalogResult {
  agents: RegistryAgent[];
  fetchedAt: number;
  stale: boolean;
}

const REGISTRY_CACHE_FILE = 'acp-registry-cache.json';
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const OFFLINE_RETRY_MS = 60 * 1000;

export function registryPlatformKey(): string | null {
  const os = platform();
  const cpu = arch();
  const osKey =
    os === 'darwin' ? 'darwin' : os === 'linux' ? 'linux' : os === 'win32' ? 'windows' : null;
  const cpuKey = cpu === 'arm64' ? 'aarch64' : cpu === 'x64' ? 'x86_64' : null;
  if (osKey === null || cpuKey === null) return null;
  return `${osKey}-${cpuKey}`;
}

const LOWERCASE_BRAND_AGENT_IDS: ReadonlySet<string> = new Set(['goose', 'fast-agent', 'crow-cli']);

export function normalizeAgentDisplayName(id: string, name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return id;
  if (LOWERCASE_BRAND_AGENT_IDS.has(id)) return trimmed;
  if (trimmed !== trimmed.toLowerCase()) return trimmed;
  return trimmed
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

const stringRecordSchema = z.record(z.string(), z.string());

const packageDistributionSchema = z.looseObject({
  package: z.string(),
  args: z.array(z.string()).optional(),
  env: stringRecordSchema.optional(),
});

const registryAgentSchema: z.ZodType<RegistryAgent> = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  version: z.string(),
  description: z.string().optional(),
  repository: z.string().optional(),
  website: z.string().optional(),
  authors: z.array(z.string()).optional(),
  license: z.string().optional(),
  icon: z.string().optional(),
  distribution: z.looseObject({
    npx: packageDistributionSchema.optional(),
    uvx: packageDistributionSchema.optional(),
    binary: z
      .record(
        z.string(),
        z.looseObject({
          archive: z.string(),
          sha256: z.string().optional(),
          cmd: z.string(),
          args: z.array(z.string()).optional(),
          env: stringRecordSchema.optional(),
        }),
      )
      .optional(),
  }),
});

const registryAgentIdSchema = z.object({ id: z.string() });

function parseCatalogJson(text: string, source: string, log: PinoLogger): RegistryAgent[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const agents = (parsed as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) return null;
  const skipped: (string | null)[] = [];
  const readable = agents.flatMap((entry) => {
    const parsed = registryAgentSchema.safeParse(entry);
    if (!parsed.success) {
      skipped.push(registryAgentIdSchema.safeParse(entry).data?.id ?? null);
      return [];
    }
    const agent = parsed.data;
    return [
      {
        ...agent,
        name: acpRegistryAgentName(agent.id, normalizeAgentDisplayName(agent.id, agent.name)),
      },
    ];
  });
  if (skipped.length > 0)
    log.warn(
      { source, skipped },
      '[acp-registry] skipped registry agents that are not in the expected shape',
    );
  if (agents.length > 0 && readable.length === 0) return null;
  return readable;
}

export interface CatalogReadOptions {
  readonly ignoreCachedFailure?: boolean;
  readonly serveExpired?: boolean;
}

export class AcpRegistry {
  private readonly cacheDir: string;
  private readonly cacheReadDirs: readonly string[];
  private readonly log: PinoLogger;
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly dispatcher: Dispatcher | undefined;
  private readonly catalogFile: string | undefined;
  private memory: CatalogResult | null = null;
  private fileCatalog: CatalogResult | null = null;
  private inflight: Promise<CatalogResult> | null = null;
  private offlineUntil = 0;
  private unreachableWithNoCopy: Error | null = null;
  private readonly seenVersions = new Map<string, string>();
  private readonly newVersionListeners = new Set<(agents: readonly RegistryAgent[]) => void>();

  constructor(opts: {
    localDir: string;
    sharedCacheDir?: string;
    log: PinoLogger;
    ttlMs?: number;
    fetchImpl?: typeof fetch;
    catalogFile?: string;
  }) {
    this.catalogFile = opts.catalogFile;
    this.cacheDir = opts.sharedCacheDir ?? opts.localDir;
    this.cacheReadDirs =
      opts.sharedCacheDir === undefined ? [opts.localDir] : [opts.sharedCacheDir, opts.localDir];
    this.log = opts.log;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.dispatcher = envProxyDispatcher(this.log);
  }

  async getCatalog(opts: CatalogReadOptions = {}): Promise<CatalogResult> {
    if (this.catalogFile !== undefined) {
      this.fileCatalog = await readCatalogFile(this.catalogFile, this.log);
      if (this.fileCatalog !== null) return this.observed(this.fileCatalog);
    }
    const copy = this.memory;
    if (copy !== null) {
      const expired = copy.stale
        ? Date.now() >= this.offlineUntil
        : Date.now() - copy.fetchedAt >= this.ttlMs;
      if (!expired) return copy;
      if (opts.serveExpired === true) {
        void this.refreshOnce().catch(() => {});
        return copy;
      }
    }
    if (
      opts.ignoreCachedFailure !== true &&
      this.unreachableWithNoCopy !== null &&
      Date.now() < this.offlineUntil
    ) {
      throw this.unreachableWithNoCopy;
    }
    return this.refreshOnce();
  }

  private refreshOnce(): Promise<CatalogResult> {
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  onNewVersions(listener: (agents: readonly RegistryAgent[]) => void): () => void {
    this.newVersionListeners.add(listener);
    return () => this.newVersionListeners.delete(listener);
  }

  private observed(catalog: CatalogResult): CatalogResult {
    const listed = new Set<string>();
    const changed = catalog.agents.filter((agent) => {
      if (listed.has(agent.id)) return false;
      listed.add(agent.id);
      const seen = this.seenVersions.get(agent.id);
      this.seenVersions.set(agent.id, agent.version);
      return seen !== undefined && seen !== agent.version;
    });
    if (changed.length > 0) for (const listener of this.newVersionListeners) listener(changed);
    return catalog;
  }

  knownAgent(id: string): RegistryAgent | undefined {
    return (this.fileCatalog ?? this.memory)?.agents.find((a) => a.id === id);
  }

  async getAgent(id: string, opts: CatalogReadOptions = {}): Promise<RegistryAgent | undefined> {
    const { agents } = await this.getCatalog(opts);
    return agents.find((a) => a.id === id);
  }

  private async refresh(): Promise<CatalogResult> {
    this.unreachableWithNoCopy = null;
    try {
      const init = { signal: AbortSignal.timeout(15_000), dispatcher: this.dispatcher };
      const res = await this.fetchImpl(ACP_REGISTRY_URL, init);
      if (!res.ok) throw new Error(`registry fetch failed: HTTP ${res.status}`);
      const text = await res.text();
      const agents = parseCatalogJson(text, ACP_REGISTRY_URL, this.log);
      if (agents === null) throw new Error('registry payload did not parse as a catalog');
      this.memory = this.observed({ agents, fetchedAt: Date.now(), stale: false });
      try {
        await tracedMkdir(this.cacheDir, {
          recursive: true,
          mode: cloudStateDirectoryMode(this.cacheDir),
        });
        await atomicWriteFile(join(this.cacheDir, REGISTRY_CACHE_FILE), text, {
          fs: tracedAtomicFs,
        });
      } catch (err) {
        this.log.warn({ err }, '[acp-registry] disk cache write failed');
      }
      return this.memory;
    } catch (err) {
      const fallback = await this.readDiskCache();
      this.offlineUntil = Date.now() + OFFLINE_RETRY_MS;
      if (fallback !== null) {
        this.log.warn({ err }, '[acp-registry] CDN unreachable — serving disk cache');
        for (const agent of fallback.agents) {
          if (!this.seenVersions.has(agent.id)) this.seenVersions.set(agent.id, agent.version);
        }
        this.memory = fallback;
        return fallback;
      }
      if (this.memory !== null) {
        this.log.warn({ err }, '[acp-registry] CDN unreachable — serving stale memory copy');
        this.memory = { ...this.memory, stale: true };
        return this.memory;
      }
      this.log.warn({ err }, '[acp-registry] CDN unreachable and no usable copy is saved');
      this.unreachableWithNoCopy = err instanceof Error ? err : new Error(String(err));
      throw this.unreachableWithNoCopy;
    }
  }

  private async readDiskCache(): Promise<CatalogResult | null> {
    for (const dir of this.cacheReadDirs) {
      const path = join(dir, REGISTRY_CACHE_FILE);
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.log.warn({ err, path }, '[acp-registry] saved registry copy could not be read');
        }
        continue;
      }
      const agents = parseCatalogJson(text, path, this.log);
      if (agents !== null) return { agents, fetchedAt: 0, stale: true };
      this.log.warn({ path }, '[acp-registry] saved registry copy is not a catalog');
    }
    return null;
  }
}

async function readCatalogFile(file: string, log: PinoLogger): Promise<CatalogResult | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const agents = parseCatalogJson(text, file, log);
  if (agents === null) throw new Error(`${file} is not a valid test registry file`);
  return { agents, fetchedAt: Date.now(), stale: false };
}

export function createBrainAcpRegistry(opts: {
  readonly lockDir: string;
  readonly homeDir: string | undefined;
  readonly log: PinoLogger;
  readonly fetchImpl?: typeof fetch;
}): AcpRegistry {
  return new AcpRegistry({
    localDir: opts.lockDir,
    sharedCacheDir: openKnowledgeAgentsDir(openKnowledgeUserHomeDir(opts.homeDir)),
    log: opts.log,
    fetchImpl: opts.fetchImpl,
    catalogFile: testRegistryFileFromEnv(process.env, (message) =>
      opts.log.warn({ reason: 'outside-test-sandbox' }, message),
    ),
  });
}

export const OK_TEST_ACP_AGENTS_FILE_ENV = 'OK_TEST_ACP_AGENTS_FILE';

const TestAgentsSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }),
);

export const OK_TEST_ACP_REGISTRY_FILE_ENV = 'OK_TEST_ACP_REGISTRY_FILE';

function sandboxedTestFileFromEnv(
  name: string,
  env: NodeJS.ProcessEnv,
  onIgnored: ((message: string) => void) | undefined,
): string | undefined {
  const file = env[name];
  if (file === undefined || file === '') return undefined;
  if (isInsideTestSandbox(file)) return file;
  onIgnored?.(`${name}=${file} is ignored because it is not inside a test sandbox`);
  return undefined;
}

export function testAgentsFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  onIgnored?: (message: string) => void,
): string | undefined {
  return sandboxedTestFileFromEnv(OK_TEST_ACP_AGENTS_FILE_ENV, env, onIgnored);
}

export function testRegistryFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  onIgnored?: (message: string) => void,
): string | undefined {
  return sandboxedTestFileFromEnv(OK_TEST_ACP_REGISTRY_FILE_ENV, env, onIgnored);
}

export async function loadTestAgents(file: string): Promise<TestAgentEntry[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  try {
    return TestAgentsSchema.parse(JSON.parse(text));
  } catch (err) {
    throw new Error(
      `${file} is not a valid test agents file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
