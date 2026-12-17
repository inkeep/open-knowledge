import {
  encodeSkillCompanion,
  locateServedSkillPath,
  parseFrontmatterRecord,
  SKILL_CANONICAL_PRECEDENCE,
  SKILL_COMPANION_TEXT_MAX_BYTES,
  SKILL_NAME_REGEX,
  type SkillFileGetSuccessSchema,
  type SkillFileKind,
  type SkillGetSuccess,
  type SkillHostId,
  type SkillsListEntry,
  type SkillsListSuccess,
  skillHostPrecedenceRank,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { SKILL_CONTENT_LIST_MAX_BYTES } from '@inkeep/openknowledge-core/public-api';
import type * as z from 'zod';
import { operationProblem } from '../brain-operation-error.ts';
import { BUNDLE_SKILL_NAME } from '../skill-bundles.ts';
import {
  managedSkillHash,
  managedSkillVersion,
  type ServedSkill,
  type ServedSkillBundle,
  type SkillCatalog,
  type SkillLinkState,
} from './catalog.ts';
import type { StudioSkillListProvenance } from './studio-provenance.ts';
import type { LocalSkillHost } from './studio-store.ts';

type SkillFileGetHandlerOutput = z.input<typeof SkillFileGetSuccessSchema>;

export interface SkillQuery {
  readonly name: string;
  readonly scope: string;
  readonly host?: string;
  readonly folder?: string;
}

export function hostOf(folderPath: string): SkillHostId | undefined {
  return locateServedSkillPath(`${folderPath}/SKILL.md`)?.host;
}

export function inHost(skill: ServedSkill, host: string | undefined): boolean {
  return host === undefined || skill.copies.some((copy) => hostOf(copy) === host);
}

export function precedenceOf(folderPath: string): number {
  const host = hostOf(folderPath);
  return host === undefined ? SKILL_CANONICAL_PRECEDENCE.length : skillHostPrecedenceRank(host);
}

export function inStudioOrder(skills: readonly ServedSkill[]): ServedSkill[] {
  return [...skills].sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      precedenceOf(a.path) - precedenceOf(b.path) ||
      a.path.localeCompare(b.path),
  );
}

function bundlePath(skill: ServedSkill, path: string): string {
  return path.slice(skill.path.length + 1);
}

export type StudioSkillEntry = SkillsListEntry & {
  frontmatter?: Record<string, unknown>;
  body?: string;
  files?: { path: string; text: string | null }[];
};

type StudioSkillsList = Omit<SkillsListSuccess, 'skills'> & { skills: StudioSkillEntry[] };

export interface StudioListOptions {
  readonly provenance?: StudioSkillListProvenance | undefined;
  readonly local?: Pick<LocalSkillHost, 'installableEditors' | 'hubOffered'> | undefined;
}

export interface StudioContentOptions {
  readonly content?: boolean;
  readonly rawSkillMd?: boolean;
  readonly signal?: AbortSignal;
}

interface EntryDetails {
  readonly size: boolean;
  readonly installableEditors?: readonly string[];
  readonly hubOffered: boolean;
  readonly links?: SkillLinkState;
}

function linkedHostsOf(skill: ServedSkill, links: SkillLinkState | undefined): SkillHostId[] {
  return skill.copies.flatMap((copy) => links?.linkedHosts.get(copy) ?? []);
}

export function hostsOf(skill: ServedSkill, links: SkillLinkState | undefined): SkillHostId[] {
  return [...skill.copies.flatMap((copy) => hostOf(copy) ?? []), ...linkedHostsOf(skill, links)];
}

function listEntry(
  skill: ServedSkill,
  forkHosts: readonly string[],
  details: EntryDetails,
): StudioSkillEntry {
  const filePaths = skill.files
    .map((file) => bundlePath(skill, file.path))
    .filter((path) => path !== 'SKILL.md');
  const managed = skill.name === BUNDLE_SKILL_NAME.discovery;
  const stamped = managed && skill.servable;
  const managedVersion = stamped ? managedSkillVersion(skill.frontmatter) : undefined;
  const managedHash = stamped ? managedSkillHash(skill.frontmatter) : undefined;
  const managedContentHash = stamped ? skill.managedContentHash : undefined;
  const { links } = details;
  const hosts = hostsOf(skill, links);
  const symlinkedHosts = linkedHostsOf(skill, links);
  const hostAliases = links?.hostAliases ?? {};
  return {
    name: skill.name,
    ...(skill.description ? { description: skill.description } : {}),
    scope: 'project',
    path: `${skill.path}/SKILL.md`,
    installed: true,
    hosts,
    hubOffered: details.hubOffered,
    ...(symlinkedHosts.length > 0 ? { symlinkedHosts } : {}),
    ...(Object.keys(hostAliases).length > 0 ? { hostAliases: { ...hostAliases } } : {}),
    ...(links !== undefined ? { linkMode: true } : {}),
    ...(details.size && skill.size !== undefined ? { size: skill.size } : {}),
    ...(details.installableEditors === undefined
      ? {}
      : { installableEditors: [...details.installableEditors] }),
    ...(filePaths.length > 0 ? { filePaths } : {}),
    ...(forkHosts.length > 0 ? { conflictHosts: [...forkHosts] } : {}),
    ...(skill.servable ? {} : { unservableReason: skill.reason }),
    ...(managed ? { managed: true } : {}),
    ...(managedVersion === undefined ? {} : { managedVersion }),
    ...(managedHash === undefined ? {} : { managedHash }),
    ...(managedContentHash === undefined ? {} : { managedContentHash }),
  };
}

type StudioListEntry = ReturnType<typeof listEntry>;

interface ListedServedSkill {
  readonly skill: ServedSkill;
  readonly entry: StudioListEntry;
}

function entryDetailsOf(catalog: SkillCatalog, options: StudioListOptions): EntryDetails {
  const { local } = options;
  return {
    size: local !== undefined,
    hubOffered: local?.hubOffered() ?? true,
    ...(local === undefined ? {} : { installableEditors: local.installableEditors() }),
    ...(catalog.skillLinks ? { links: catalog.skillLinks() } : {}),
  };
}

async function listedEntries(
  catalog: SkillCatalog,
  skills: readonly ServedSkill[],
  options: StudioListOptions,
): Promise<ListedServedSkill[]> {
  const { provenance } = options;
  const entryDetails = entryDetailsOf(catalog, options);
  const tracked = new Set<string>();
  const listed: ListedServedSkill[] = [];
  for (const skill of skills) {
    const entry = listEntry(
      skill,
      skills
        .filter((other) => other !== skill && other.name === skill.name)
        .flatMap((other) => hostsOf(other, entryDetails.links)),
      entryDetails,
    );
    const first = !tracked.has(skill.name);
    tracked.add(skill.name);
    listed.push({
      skill,
      entry:
        provenance !== undefined && first
          ? { ...entry, ...(await provenance.fields(skill)) }
          : entry,
    });
  }
  provenance?.flush();
  return listed;
}

async function withContent(
  catalog: SkillCatalog,
  options: {
    readonly names?: ReadonlySet<string>;
    readonly folderPath?: string;
    readonly signal?: AbortSignal;
    readonly maxBytes: number;
  },
) {
  if (!catalog.listServedSkillsWithContent)
    throw operationProblem(501, 'not-implemented', 'Skill content is unavailable.');
  const listing = await catalog.listServedSkillsWithContent(options);
  if (listing.kind === 'too-large')
    throw operationProblem(
      400,
      'payload-too-large',
      `The skills' files add up to more than ${SKILL_CONTENT_LIST_MAX_BYTES / (1024 * 1024)} MiB, so one page cannot carry them. List them with a smaller limit or without includeContent, then read each with brains_skills_get and includeContent set to true.`,
    );
  return listing;
}

function contentOf(skill: ServedSkill, bundle: ServedSkillBundle | undefined) {
  const skillMd = bundle?.files.find((file) => file.path === `${skill.path}/SKILL.md`);
  if (!bundle || !skillMd) return undefined;
  const frontmatter = parseFrontmatterRecord(skillMd.text) ?? {};
  return {
    path: skillMd.path,
    skillMd: skillMd.text,
    frontmatter: { ...frontmatter, ...knownFrontmatter(skill.name, frontmatter) },
    body: stripFrontmatter(skillMd.text).body,
    files: [
      ...bundle.files
        .filter((file) => file !== skillMd)
        .map((file) => ({ path: bundlePath(skill, file.path), text: file.text })),
      ...(bundle.assets ?? []).map((file) => ({
        path: bundlePath(skill, file.path),
        text: null,
      })),
    ],
  };
}

function rawFiles(content: NonNullable<ReturnType<typeof contentOf>>) {
  return [{ path: 'SKILL.md', text: content.skillMd }, ...content.files];
}

function withSkillContent(
  skill: ServedSkill,
  entry: StudioListEntry,
  bundle: ServedSkillBundle | undefined,
  rawSkillMd: boolean | undefined,
) {
  const content = contentOf(skill, bundle);
  if (!content) return entry;
  if (rawSkillMd === true) return { ...entry, files: rawFiles(content) };
  const { frontmatter, body, files } = content;
  return { ...entry, frontmatter, body, files };
}

export async function listStudioSkills(
  catalog: SkillCatalog,
  scope: string | undefined,
  options: StudioListOptions & StudioContentOptions = {},
): Promise<StudioSkillsList> {
  if (scope !== undefined && scope !== 'project') {
    if (scope !== 'global') throw operationProblem(400, 'invalid-request', 'Invalid skill scope.');
    return { skills: [], truncated: false };
  }
  const listing =
    options.content === true
      ? await withContent(catalog, {
          signal: options.signal,
          maxBytes: SKILL_CONTENT_LIST_MAX_BYTES,
        })
      : { ...(await catalog.listServedSkillsWithRevision()), bundles: undefined };
  options.signal?.throwIfAborted();
  const listed = await listedEntries(catalog, inStudioOrder(listing.skills), options);
  return {
    skills: listed.map(({ skill, entry }) =>
      listing.bundles === undefined
        ? entry
        : withSkillContent(skill, entry, listing.bundles.get(skill.path), options.rawSkillMd),
    ),
    truncated: false,
    ...(listing.revision === undefined ? {} : { revision: listing.revision }),
  };
}

export async function listStudioSkillsNamed(
  catalog: SkillCatalog,
  listing: { readonly skills: readonly ServedSkill[]; readonly revision: string | undefined },
  names: ReadonlySet<string>,
  options: StudioListOptions & StudioContentOptions = {},
): Promise<{ readonly skills: StudioSkillEntry[]; readonly revision: string | undefined }> {
  if (names.size === 0) return { skills: [], revision: listing.revision };
  const content =
    options.content === true
      ? await withContent(catalog, {
          names,
          signal: options.signal,
          maxBytes: SKILL_CONTENT_LIST_MAX_BYTES,
        })
      : undefined;
  options.signal?.throwIfAborted();
  const skills = content?.skills ?? listing.skills.filter((skill) => names.has(skill.name));
  const listed = await listedEntries(catalog, inStudioOrder(skills), options);
  const unchanged =
    content === undefined ||
    (content.atHead &&
      content.missing.size === 0 &&
      (await catalog.revision()) === listing.revision);
  return {
    skills: listed.map(({ skill, entry }) =>
      content === undefined
        ? entry
        : withSkillContent(skill, entry, content.bundles.get(skill.path), options.rawSkillMd),
    ),
    revision: unchanged ? listing.revision : undefined,
  };
}

export async function readStudioSkillRecord(
  catalog: SkillCatalog,
  query: SkillQuery,
  options: StudioListOptions & StudioContentOptions = {},
): Promise<StudioListEntry> {
  assertSkillScope(query);
  const named = await namedSkills(catalog, query);
  const selection = foundIn(
    named.map((skill) => ({ skill })),
    query,
  ).skill;
  const entryDetails = entryDetailsOf(catalog, options);
  let entry = listEntry(
    selection,
    named
      .filter((other) => other !== selection && other.name === selection.name)
      .flatMap((other) => hostsOf(other, entryDetails.links)),
    entryDetails,
  );
  if (options.provenance !== undefined && named[0] === selection) {
    entry = { ...entry, ...(await options.provenance.fields(selection)) };
    options.provenance.flush();
  }
  if (options.content !== true) return entry;
  const listing = await withContent(catalog, {
    names: new Set([query.name]),
    folderPath: selection.path,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    maxBytes: Number.POSITIVE_INFINITY,
  });
  const bundle = listing.bundles.get(selection.path);
  if (bundle === undefined) {
    if (listing.missing.has(selection.path))
      throw operationProblem(
        409,
        'concurrent-operation',
        'The skill changed while it was read; read it again.',
      );
    throw operationProblem(404, 'not-found', 'Skill not found.');
  }
  const content = contentOf(selection, bundle);
  if (!content) throw operationProblem(404, 'not-found', 'Skill not found.');
  if (options.rawSkillMd === true) return { ...entry, files: rawFiles(content) };
  const { frontmatter, body, files } = content;
  return { ...entry, frontmatter, body, files };
}

export function wellFormedSkillName(name: string): boolean {
  return name.length <= 64 && SKILL_NAME_REGEX.test(name);
}

function assertSkillScope(query: SkillQuery): void {
  if (query.scope !== 'project' && query.scope !== 'global')
    throw operationProblem(400, 'invalid-request', 'Invalid skill scope.');
}

async function namedSkills(catalog: SkillCatalog, query: SkillQuery): Promise<ServedSkill[]> {
  assertSkillScope(query);
  return query.scope === 'project'
    ? inStudioOrder(await catalog.listServedSkills({ name: query.name }))
    : [];
}

function foundIn<T extends { readonly skill: ServedSkill }>(
  named: readonly T[],
  query: SkillQuery,
): T {
  const found = named.find(({ skill }) => inHost(skill, query.host));
  if (!found)
    throw wellFormedSkillName(query.name)
      ? operationProblem(404, 'not-found', 'Skill not found.')
      : operationProblem(400, 'invalid-request', 'Invalid skill name.');
  return found;
}

export async function findSkill(catalog: SkillCatalog, query: SkillQuery): Promise<ServedSkill> {
  const named = await namedSkills(catalog, query);
  const { folder } = query;
  if (folder !== undefined) {
    const holder = named.find((skill) => skill.copies.includes(folder));
    if (holder === undefined)
      throw operationProblem(404, 'not-found', 'That folder holds no copy of the skill.');
    return { ...holder, path: folder };
  }
  return foundIn(
    named.map((skill) => ({ skill })),
    query,
  ).skill;
}

function knownFrontmatter(name: string, frontmatter: Record<string, unknown>) {
  return {
    name: typeof frontmatter.name === 'string' ? frontmatter.name : name,
    description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
  };
}

export async function readStudioSkill(
  catalog: SkillCatalog,
  query: SkillQuery,
): Promise<SkillGetSuccess> {
  const skill = await findSkill(catalog, query);
  const bundle = await catalog.readServedSkill(skill.path);
  const content = contentOf(skill, bundle);
  if (!content) throw operationProblem(404, 'not-found', 'Skill not found.');
  return {
    skill: {
      name: skill.name,
      scope: 'project',
      path: content.path,
      ...(skill.name === BUNDLE_SKILL_NAME.discovery ? { managed: true } : {}),
      frontmatter: knownFrontmatter(skill.name, content.frontmatter),
      body: content.body,
      files: content.files,
    },
  };
}

export function skillFileKind(path: string): SkillFileKind {
  const [first, ...rest] = path.split('/');
  if (first === 'references' && rest.length > 0) return 'reference';
  if (first === 'scripts' && rest.length > 0) return 'script';
  return path === 'SKILL.md' ? 'reference' : 'file';
}

export function assertBundlePath(path: string): void {
  const segments = path.split('/');
  if (
    path.includes('\0') ||
    path.includes('\\') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  )
    throw operationProblem(400, 'invalid-request', 'Invalid skill file path.');
}

export async function readStudioSkillFile(
  catalog: SkillCatalog,
  query: SkillQuery & { readonly path: string; readonly bytes?: '1' },
  options: { readonly folderHost?: boolean } = {},
): Promise<SkillFileGetHandlerOutput> {
  assertBundlePath(query.path);
  const skill = await findSkill(catalog, query);
  if (query.bytes === '1') {
    const bytes = await catalog.readServedSkillBytes?.(`${skill.path}/${query.path}`);
    if (!bytes) throw operationProblem(404, 'not-found', 'Skill file bytes not found.');
    const encoded = await encodeSkillCompanion(query.path, bytes);
    const descriptor = skill.files.find((file) => file.path === `${skill.path}/${query.path}`);
    if (
      descriptor?.digest.startsWith('sha256:') &&
      descriptor.digest !== `sha256:${encoded.sha256}`
    )
      throw operationProblem(409, 'concurrent-operation', 'Skill file changed while reading it.');
    return { ...encoded, kind: skillFileKind(query.path), text: '' };
  }
  const asset = skill.files.find(
    (file) => file.path === `${skill.path}/${query.path}` && file.kind === 'asset',
  );
  if (asset)
    return {
      path: query.path,
      kind: skillFileKind(query.path),
      text:
        options.folderHost !== true && asset.size > SKILL_COMPANION_TEXT_MAX_BYTES
          ? ''
          : ((await catalog.readServedSkillFile(asset.path))?.text ?? ''),
      asset: {
        size: asset.size,
        digest: asset.digest,
        downloadPath: `/${asset.path.split('/').map(encodeURIComponent).join('/')}`,
      },
    };
  for (const path of [
    query.path,
    ...(options.folderHost === true ? siblingDocPath(query.path) : []),
  ]) {
    const read = await catalog.readServedSkillFile(`${skill.path}/${path}`);
    if (read) return { path, kind: skillFileKind(path), text: read.text };
  }
  throw operationProblem(404, 'not-found', 'Skill file not found.');
}

function siblingDocPath(path: string): string[] {
  if (/\.md$/i.test(path)) return [`${path}x`];
  if (/\.mdx$/i.test(path)) return [path.slice(0, -1)];
  return [];
}
