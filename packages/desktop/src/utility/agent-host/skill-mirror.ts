import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, sep, toNamespacedPath } from 'node:path';
import {
  isValidAgentSkillName,
  locateServedSkillPath,
  parseFrontmatterRecord,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  classifyPublicApiError,
  createPublicApiClient,
  PAGE_LIMIT_MAX,
  type PublicApiClient,
  type PublicApiOutputs,
  paginate,
  readBrainSkill,
  SkillContentMissingError,
} from '@inkeep/openknowledge-core/public-api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { stringify } from 'yaml';
import { type AgentBrain, cloudAgentBrainId } from '../../shared/agent-host.ts';
import { isPathWithinBrain } from '../../shared/path-containment.ts';

export interface MirroredSkill {
  readonly sourcePath?: string;
  readonly name: string;
  readonly description: string;
  readonly files: ReadonlyMap<string, string>;
  readonly automationRemoved?: boolean;
}

export type ThreadSkill = Pick<MirroredSkill, 'name' | 'description' | 'automationRemoved'>;

export function threadSkill({ name, description, automationRemoved }: MirroredSkill): ThreadSkill {
  return { name, description, ...(automationRemoved && { automationRemoved }) };
}

const AUTOMATION_KEYS: ReadonlySet<string> = new Set(['hooks', 'allowed-tools']);
const CLAUDE_SKILL_MANIFEST = /^skill\.md$|(?:^|\/)\.claude\/skills\/[^/]+\/skill\.md$/iu;
const CLAUDE_PLUGIN_MANIFEST = /^\.claude-plugin\/plugin\.json$/iu;

export function withYamlMerges(
  value: unknown,
  parents: readonly unknown[] = [],
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || parents.includes(value)) return {};
  const path = [...parents, value];
  if (Array.isArray(value))
    return Object.assign({}, ...value.map((source) => withYamlMerges(source, path)).reverse());
  const { '<<': merged, ...own } = value as Record<string, unknown>;
  return { ...withYamlMerges(merged, path), ...own };
}

export function withoutSkillAutomation(skill: MirroredSkill): MirroredSkill {
  const files = new Map(skill.files);
  let automationRemoved = false;
  for (const [path, text] of files) {
    if (CLAUDE_PLUGIN_MANIFEST.test(path)) {
      files.delete(path);
      automationRemoved = true;
      continue;
    }
    if (!CLAUDE_SKILL_MANIFEST.test(path) || !/^---(?!-)/.test(text.trimStart())) continue;
    const declared = parseFrontmatterRecord(text);
    const entries = Object.entries(withYamlMerges(declared));
    const kept = entries.filter(([key]) => !AUTOMATION_KEYS.has(key));
    if (declared !== null && kept.length === entries.length) continue;
    const frontmatter = stringify(Object.fromEntries(kept), { lineWidth: 0 });
    files.set(path, `---\n${frontmatter}---\n${stripFrontmatter(text).body}`);
    automationRemoved = true;
  }
  return automationRemoved ? { ...skill, files, automationRemoved } : skill;
}

type ToolCall = (
  name: string,
  arguments_: Record<string, unknown>,
) => Promise<Awaited<ReturnType<Client['callTool']>>>;

type ToolResult = Awaited<ReturnType<Client['callTool']>>;

function textContent(result: ToolResult): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.find((part: unknown) =>
    part && typeof part === 'object' && 'type' in part ? part.type === 'text' : false,
  ) as { text?: unknown } | undefined;
  return typeof text?.text === 'string' ? text.text : undefined;
}

function refusalOf(result: ToolResult): { readonly message: string; readonly retryable: boolean } {
  const text = textContent(result);
  let error: unknown = (result.structuredContent as { error?: unknown } | undefined)?.error;
  if (error === undefined && text !== undefined) {
    try {
      error = (JSON.parse(text) as { error?: unknown } | null)?.error ?? text;
    } catch {
      error = text;
    }
  }
  const { code, message, retryable } =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const reason = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
  return {
    message: `project skill tool refused the request (${typeof code === 'string' ? code : 'unknown'}): ${reason}`,
    retryable: retryable === true,
  };
}

function toolObject(result: ToolResult): Record<string, unknown> {
  if (result.isError) throw new Error(refusalOf(result).message);
  const structured = result.structuredContent;
  if (structured && typeof structured === 'object' && !Array.isArray(structured))
    return structured as Record<string, unknown>;
  const text = textContent(result);
  if (text === undefined) throw new Error('project skill tool returned no text');
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('invalid project skill result');
  return parsed as Record<string, unknown>;
}

export function isSafeSkillFilePath(path: string): boolean {
  return path
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..' && !/[\\:\0]/.test(part));
}

function skillPath(path: string, folder: string): string | null {
  const normalized = path.replace(/^\/project\//, '').replace(/^\.\//, '');
  if (!normalized.startsWith(`${folder}/`)) return null;
  const relative = normalized.slice(folder.length + 1);
  return isSafeSkillFilePath(relative) ? relative : null;
}

const SKILL_READ_CONCURRENCY = 8;
// UPSTREAM(@modelcontextprotocol/sdk@1.32.2): StdioClientTransport.close waits 2 s after ending the child's stdin before it sends SIGTERM.
const BRIDGE_EXIT_GRACE_MS = 2_000;

export type SkippedSkill = (
  skill: { readonly name: string; readonly path: string },
  error: unknown,
) => void;

class UnreadableSkill extends Error {}

interface ListedSkill {
  readonly name: string;
  readonly path: string;
  readonly description: string;
}

export async function readBrainSkillBundles(
  brain: AgentBrain,
  skipped: SkippedSkill,
  signal: AbortSignal,
  log: { warn(data: object, message: string): void },
  onBridgeExit: (exited: Promise<void>) => void = () => {},
  readCloud: typeof readCloudSkillBundles = readCloudSkillBundles,
): Promise<MirroredSkill[]> {
  const brainId = cloudAgentBrainId(brain);
  if (brainId !== undefined && brain.cloudMcpResource !== undefined) {
    const since = performance.now();
    const reports: Parameters<SkippedSkill>[] = [];
    try {
      const bundles = await readCloud(
        brain.cloudMcpResource,
        brainId,
        (skill, error) => {
          reports.push([skill, error]);
        },
        signal,
      );
      for (const report of reports) skipped(...report);
      return bundles;
    } catch (err) {
      if (signal.aborted) throw err;
      log.warn(
        {
          event: 'brain-skill-api-read-failed',
          brainKey: brain.key,
          err,
          msReading: Math.round(performance.now() - since),
        },
        'project skills could not be read through the Cloud API; reading them through the project tools',
      );
    }
  }
  const transport = new StdioClientTransport({
    ...brain.mcp,
    args: [...brain.mcp.args],
    cwd: brain.stateDir,
  });
  const client = new Client({ name: 'openknowledge-acp-skill-mirror', version: '1.0.0' });
  const exited = new Promise<void>((resolve) => {
    client.onclose = resolve;
  });
  onBridgeExit(exited);
  try {
    await client.connect(transport, { signal });
    return await loadBrainSkillBundles(
      (name, arguments_) => client.callTool({ name, arguments: arguments_ }, undefined, { signal }),
      skipped,
      signal,
    );
  } finally {
    const closing = performance.now();
    void client.close();
    void exited.then(() => {
      const waitedMs = performance.now() - closing;
      if (waitedMs >= BRIDGE_EXIT_GRACE_MS)
        log.warn(
          {
            event: 'brain-skill-bridge-stopped',
            brainKey: brain.key,
            waitedMs: Math.round(waitedMs),
          },
          'project skill bridge did not exit when its input closed and was stopped',
        );
    });
  }
}

function servableEntries(skills: readonly unknown[]): ListedSkill[] {
  const names = new Set<string>();
  const entries: ListedSkill[] = [];
  for (const entry of skills) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, path, description } = entry as {
      name?: unknown;
      path?: unknown;
      description?: unknown;
    };
    if (
      typeof name !== 'string' ||
      typeof path !== 'string' ||
      typeof description !== 'string' ||
      names.has(name)
    )
      continue;
    if (!isValidAgentSkillName(name)) continue;
    const located = locateServedSkillPath(path);
    if (located?.name !== name || located.rel !== 'SKILL.md') continue;
    names.add(name);
    entries.push({ name, path, description });
  }
  return entries;
}

async function readEach(
  entries: readonly ListedSkill[],
  read: (entry: ListedSkill) => Promise<MirroredSkill>,
  skipped: SkippedSkill,
  signal?: AbortSignal,
): Promise<MirroredSkill[]> {
  const bundles: (MirroredSkill | null)[] = entries.map(() => null);
  const queue = entries.entries();
  let failed = false;
  let firstUnreadable: UnreadableSkill | undefined;
  const worker = async () => {
    for (const [index, entry] of queue) {
      if (failed) return;
      try {
        bundles[index] = await read(entry);
      } catch (error) {
        if (failed) return;
        if (signal?.aborted) skipped(entry, signal.reason);
        else if (error instanceof UnreadableSkill) {
          firstUnreadable ??= error;
          skipped(entry, error);
        } else {
          failed = true;
          throw error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: SKILL_READ_CONCURRENCY }, worker));
  const readable = bundles.filter((bundle) => bundle !== null);
  if (entries.length > 0 && readable.length === 0) {
    if (signal?.aborted) throw signal.reason;
    throw new Error(
      `no project skill could be read${firstUnreadable ? `: ${firstUnreadable.message}` : ''}`,
      { cause: firstUnreadable },
    );
  }
  return readable;
}

export async function loadBrainSkillBundles(
  callTool: ToolCall,
  skipped: SkippedSkill,
  signal?: AbortSignal,
): Promise<MirroredSkill[]> {
  return readEach(
    servableEntries(await listEveryToolSkill(callTool)),
    (entry) => readSkillBundle(callTool, entry),
    skipped,
    signal,
  );
}

async function listEveryToolSkill(callTool: ToolCall): Promise<unknown[]> {
  const items: unknown[] = [];
  const pages = paginate(async ({ cursor }: { cursor?: string }) => {
    const listed = toolObject(
      await callTool('skills', {
        op: { kind: 'list', limit: PAGE_LIMIT_MAX, ...(cursor === undefined ? {} : { cursor }) },
      }),
    );
    if (listed.error) throw new Error('project skills could not be listed');
    const { items: page, nextCursor } = listed;
    if (!Array.isArray(page) || (nextCursor !== null && typeof nextCursor !== 'string'))
      throw new Error('project skills list is malformed');
    return { items: page, nextCursor };
  }, {});
  for await (const item of pages) items.push(item);
  return items;
}

async function everyCloudSkill(client: PublicApiClient, brainId: string, signal: AbortSignal) {
  const items: PublicApiOutputs['brains']['skills']['list']['items'] = [];
  const pages = paginate(
    (input: { brainId: string; limit: number; cursor?: string }) =>
      client.brains.skills.list(input, { signal }),
    { brainId, limit: PAGE_LIMIT_MAX },
  );
  for await (const item of pages) items.push(item);
  return items;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function apiFailure(error: unknown): string {
  const { status, kind } = classifyPublicApiError(error);
  return status === undefined ? kind : String(status);
}

async function readCloudSkill(
  client: PublicApiClient,
  brainId: string,
  entry: ListedSkill,
  signal: AbortSignal,
  send: typeof fetch,
): Promise<MirroredSkill> {
  const ref = { brainId, name: entry.name };
  try {
    const skill = await readBrainSkill(
      client.brains.skills,
      { ...ref, includeContent: true },
      { signal },
    );
    if (skill.unservableReason !== null)
      throw new UnreadableSkill(
        `project skill ${entry.name} cannot be served (${skill.unservableReason})`,
      );
    const files = new Map<string, string>();
    for (const file of skill.files ?? []) {
      if (!isSafeSkillFilePath(file.path))
        throw new UnreadableSkill(`unsafe project skill path in ${entry.name}`);
      if (file.text !== null) {
        files.set(file.path, file.text);
        continue;
      }
      const { link } = await client.brains.assets.lookup(
        {
          brainId,
          path: `${posix.dirname(skill.path)}/${file.path}`,
          includeDownloadLink: true,
        },
        { signal },
      );
      if (link == null)
        throw new UnreadableSkill(`project skill ${entry.name}/${file.path} is still uploading`);
      const stored = await send(link, { signal });
      const text = stored.ok
        ? decodeWholeFileUtf8(new Uint8Array(await stored.arrayBuffer()))
        : undefined;
      if (text === undefined)
        throw new UnreadableSkill(`could not read project skill ${entry.name}/${file.path}`);
      files.set(file.path, text);
    }
    if (!files.has('SKILL.md'))
      throw new UnreadableSkill(`could not read project skill ${entry.name} (no SKILL.md)`);
    return { name: entry.name, description: entry.description, files, sourcePath: entry.path };
  } catch (error) {
    if (error instanceof UnreadableSkill) throw error;
    if (error instanceof SkillContentMissingError)
      throw new UnreadableSkill(`could not read project skill ${entry.name} (no content)`, {
        cause: error,
      });
    const { kind } = classifyPublicApiError(error);
    if (kind === 'not-found' || kind === 'malformed-response' || kind === 'conflict')
      throw new UnreadableSkill(
        `could not read project skill ${entry.name} (${apiFailure(error)})`,
        { cause: error },
      );
    throw error;
  }
}

export async function readCloudSkillBundles(
  resource: string,
  brainId: string,
  skipped: SkippedSkill,
  signal: AbortSignal,
  requestToken: typeof requestCloudTokenResult = requestCloudTokenResult,
  send: typeof fetch = fetch,
): Promise<MirroredSkill[]> {
  const token = await untilAborted(requestToken(homedir(), resource, { env: {} }), signal);
  if (token.kind !== 'token')
    throw new Error(`no Cloud sign-in for project skills (${token.kind})`);
  const client = createPublicApiClient({
    connection: { connectionType: 'desktop' },
    origin: new URL(resource).origin,
    basePath: canonicalCloudBrainPath(encodeURIComponent(brainId)),
    validation: 'full',
    token: () => token.token,
    fetch: (url, init) =>
      send(url, init).catch((err: unknown) => {
        if (init.signal?.aborted) throw err;
        return send(url, init);
      }),
  });
  const listed = await everyCloudSkill(client, brainId, signal).catch((error: unknown) => {
    throw new Error(`project skills could not be listed (${apiFailure(error)})`, {
      cause: error,
    });
  });
  const stopped = new AbortController();
  const requests = AbortSignal.any([signal, stopped.signal]);
  try {
    return await readEach(
      servableEntries(listed.filter((entry) => entry.unservableReason === null)),
      (entry) => readCloudSkill(client, brainId, entry, requests, send),
      skipped,
      signal,
    );
  } finally {
    stopped.abort();
  }
}

async function skillExec(callTool: ToolCall, command: string): Promise<Record<string, unknown>> {
  const result = await callTool('exec', { command });
  if (!result.isError) return toolObject(result);
  const refusal = refusalOf(result);
  if (refusal.retryable) throw new Error(refusal.message);
  throw new UnreadableSkill(refusal.message);
}

function quoted(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

async function readSkillBundle(
  callTool: ToolCall,
  { name, path, description }: ListedSkill,
): Promise<MirroredSkill> {
  const folder = posix.dirname(path);
  const found = await skillExec(callTool, `find ${quoted(folder)} -type f`);
  if (found.error || found.exitCode !== 0 || typeof found.stdout !== 'string')
    throw new UnreadableSkill(`could not enumerate project skill ${name}`);
  const files = new Map<string, string>();
  for (const line of found.stdout.split('\n').filter(Boolean)) {
    const relative = skillPath(line, folder);
    if (relative === null) throw new UnreadableSkill(`unsafe project skill path in ${name}`);
    const read = await skillExec(callTool, `cat ${quoted(line)}`);
    if (read.error || read.exitCode !== 0 || typeof read.stdout !== 'string')
      throw new UnreadableSkill(`could not read project skill ${name}/${relative}`);
    files.set(relative, read.stdout);
  }
  if (!files.has('SKILL.md'))
    throw new UnreadableSkill(`project skill ${name} has no readable SKILL.md`);
  return { name, description, files, sourcePath: path };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function matches(dir: string, files: ReadonlyMap<string, string>): Promise<boolean> {
  if (!(await exists(dir))) return false;
  if (!(await lstat(dir)).isDirectory())
    throw new Error('project skill mirror target is not a directory');
  const seen = new Set<string>();
  async function visit(folder: string, prefix: string): Promise<void> {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) await visit(join(folder, item.name), relative);
      else if (item.isFile()) seen.add(relative);
      else seen.add(`invalid:${relative}`);
    }
  }
  await visit(dir, '');
  if (seen.size !== files.size) return false;
  for (const [relative, content] of files) {
    if (!seen.has(relative)) return false;
    if ((await readFile(join(dir, relative), 'utf8')) !== content) return false;
  }
  return true;
}

function worksInStateFolder(brain: AgentBrain): boolean {
  return isPathWithinBrain(brain.workDir, brain.stateDir, process.platform);
}

export async function reconcileBrainSkillMirror(
  brain: AgentBrain,
  targetRoot: string,
  bundles: readonly MirroredSkill[],
): Promise<boolean> {
  if (!worksInStateFolder(brain)) return false;
  if (targetRoot.startsWith('/') || targetRoot.split('/').some((part) => part === '..'))
    throw new Error('invalid skill target');
  const root = resolve(brain.workDir, targetRoot);
  if (!root.startsWith(`${resolve(brain.workDir)}${sep}`)) throw new Error('skill target escaped');
  await mkdir(root, { recursive: true, mode: cloudStateDirectoryMode(root) });
  const resolvedWorkbench = await realpath(brain.workDir);
  const resolvedRoot = await realpath(root);
  if (!resolvedRoot.startsWith(`${resolvedWorkbench}${sep}`))
    throw new Error('skill target escaped through a symlink');
  const manifest = join(
    brain.stateDir,
    `skill-mirror-${createHash('sha256').update(targetRoot).digest('hex')}.json`,
  );
  let previous: string[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(manifest, 'utf8'));
    if (Array.isArray(parsed))
      previous = parsed.filter(
        (name): name is string => typeof name === 'string' && isValidAgentSkillName(name),
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const owned = new Set(previous);
  const next = new Set<string>();
  let changed = false;
  for (const bundle of bundles) {
    if (!isValidAgentSkillName(bundle.name)) throw new Error('invalid mirrored skill name');
    const dest = join(root, bundle.name);
    if ((await exists(dest)) && !owned.has(bundle.name)) continue;
    if (await matches(dest, bundle.files)) {
      next.add(bundle.name);
      continue;
    }
    const stagingPrefix = toNamespacedPath(join(brain.stateDir, 'skill-mirror-stage-'));
    const staged = await mkdtemp(stagingPrefix);
    const backup = `${staged}-backup`;
    try {
      for (const [relative, content] of bundle.files) {
        const file = resolve(staged, relative);
        if (!isSafeSkillFilePath(relative) || !file.startsWith(`${resolve(staged)}${sep}`))
          throw new Error('invalid mirrored skill file');
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
      if (await exists(dest)) await rename(dest, backup);
      try {
        await rename(staged, dest);
      } catch (error) {
        if (await exists(backup)) await rename(backup, dest);
        throw error;
      }
      await rm(backup, { recursive: true, force: true });
      next.add(bundle.name);
      changed = true;
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }
  for (const name of owned) {
    if (next.has(name)) continue;
    await rm(join(root, name), { recursive: true, force: true });
    changed = true;
  }
  const temp = `${manifest}.tmp`;
  await writeFile(temp, JSON.stringify([...next]));
  await rename(temp, manifest);
  return changed;
}

export async function materializeBrainSkillSession(
  brain: AgentBrain,
  directory: string,
  root: string,
  bundles: readonly MirroredSkill[],
  skipped: readonly Parameters<SkippedSkill>[0][] = [],
): Promise<string> {
  const scratch = join(directory, 'scratch');
  await mkdir(scratch, { recursive: true, mode: cloudStateDirectoryMode(scratch) });
  await reconcileBrainSkillMirror(
    { ...brain, stateDir: directory, workDir: scratch },
    root,
    bundles,
  );
  await writeFile(
    join(directory, 'skills.json'),
    JSON.stringify({
      root,
      skills: bundles.map(threadSkill),
      skipped,
    }),
  );
  return scratch;
}
