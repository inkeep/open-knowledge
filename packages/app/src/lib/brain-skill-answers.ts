import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';

type SkillOutputs = PublicApiOutputs['brains']['skills'];
type BrainSkill = SkillOutputs['get'];
type SkillWarnings = SkillOutputs['move']['warnings'];

export function storedWarnings(warnings: SkillWarnings = []) {
  return {
    warnings: warnings.map(({ detail }) => detail),
    warningCodes: warnings.map(({ code }) => code.replaceAll('_', '-')),
  };
}

function withoutNulls<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null));
}

type StoredScope = 'project' | 'global';

function storedSkill(
  skill: BrainSkill,
  hostAliases: Readonly<Record<string, string>>,
  scope: StoredScope,
) {
  const { description, size, unservableReason, origin, plugin } = skill;
  return {
    name: skill.name,
    ...(description === null ? {} : { description }),
    scope,
    path: skill.path,
    installed: true,
    hosts: skill.hosts,
    hubOffered: true,
    linkMode: true,
    ...(skill.symlinkedHosts.length > 0 ? { symlinkedHosts: skill.symlinkedHosts } : {}),
    ...(Object.keys(hostAliases).length > 0 ? { hostAliases } : {}),
    ...(size === null ? {} : { size }),
    ...(skill.filePaths.length > 0 ? { filePaths: skill.filePaths } : {}),
    ...(skill.forks.length > 0 ? { conflictHosts: skill.forks.map((fork) => fork.host) } : {}),
    ...(unservableReason === null
      ? {}
      : { unservableReason: unservableReason.replaceAll('_', '-') }),
    ...(skill.managed ? { managed: true } : {}),
    ...(origin === null ? {} : { origin: withoutNulls(origin) }),
    ...(skill.modified ? { modified: true } : {}),
    ...(skill.revertable ? { revertable: true } : {}),
    ...(plugin === null ? {} : { plugin: withoutNulls(plugin) }),
  };
}

export function storedSkillsList(
  { items, etag, hostAliases }: SkillOutputs['list'],
  scope: StoredScope = 'project',
) {
  return {
    skills: items.flatMap((skill) => [
      storedSkill(skill, hostAliases, scope),
      ...skill.forks.map((fork) => ({
        name: skill.name,
        ...(fork.description === null ? {} : { description: fork.description }),
        scope,
        path: fork.path,
        ...(scope === 'global' ? { hostQualifier: fork.host } : {}),
        installed: true,
        hosts: [fork.host],
        hubOffered: true,
        linkMode: true,
        conflictHosts: skill.hosts,
      })),
    ]),
    truncated: false,
    ...(etag === null ? {} : { revision: etag }),
  };
}

export function storedSkillContent(skill: BrainSkill, scope: StoredScope = 'project') {
  const files = skill.files ?? [];
  const skillMd = files.find((file) => file.path === 'SKILL.md')?.text ?? '';
  return {
    skill: {
      name: skill.name,
      scope,
      path: skill.path,
      ...(skill.managed ? { managed: true } : {}),
      frontmatter: { name: skill.name, description: skill.description ?? '' },
      body: stripFrontmatter(skillMd).body,
      files: files.filter((file) => file.path !== 'SKILL.md'),
    },
  };
}

export function storedSkillPut({
  skill,
  created,
  warnings,
}: Pick<SkillOutputs['update'], 'skill' | 'created' | 'warnings'>) {
  return { path: skill.path, created, ...storedWarnings(warnings) };
}

export function storedSkillImport(
  { skill, outcome, warnings }: Pick<SkillOutputs['import'], 'skill' | 'outcome' | 'warnings'>,
  source: unknown,
) {
  return {
    name: skill.name,
    path: skill.path,
    created: outcome === 'created',
    alreadyImported: outcome === 'unchanged',
    provenance: { source: typeof source === 'string' ? source : '', contentHash: '' },
    ...storedWarnings(warnings),
  };
}
