import { RESERVED_PROJECT_SKILL_NAME } from './editors.ts';
import { ISOLATED_PROFILE } from './isolated-profile.ts';

export const AGENTS_SKILLS_ROOT = '.agents/skills';

export const PACK_SKILL_PREFIX = 'open-knowledge-pack-';

export function isOpenKnowledgeSkillsSource(source: string): boolean {
  const raw = source.trim();
  if (raw === OPENKNOWLEDGE_SKILLS_REPO) return true;

  if (!raw.includes('://') && !raw.includes('@')) return false;

  if (raw.includes('://')) {
    try {
      const url = new URL(raw);
      return TRUSTED_SKILL_HOSTS.has(url.hostname.toLowerCase()) && pathIsOurRepo(url.pathname);
    } catch {
      return false;
    }
  }
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(.+)$/.exec(raw);
  if (scp) return TRUSTED_SKILL_HOSTS.has(scp[1].toLowerCase()) && pathIsOurRepo(scp[2]);
  return false;
}

export const SKILLS_SH_HOST = 'skills.sh';

const TRUSTED_SKILL_HOSTS: ReadonlySet<string> = new Set([
  SKILLS_SH_HOST,
  `www.${SKILLS_SH_HOST}`,
  'github.com',
  'www.github.com',
  'raw.githubusercontent.com',
]);

function pathIsOurRepo(pathname: string): boolean {
  const trimmed = pathname.replace(/^\/+/, '').replace(/\.git$/, '');
  return (
    trimmed === OPENKNOWLEDGE_SKILLS_REPO || trimmed.startsWith(`${OPENKNOWLEDGE_SKILLS_REPO}/`)
  );
}

export const RENAMED_PACK_SKILLS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    'open-knowledge-pack-plain-notes': 'note-taking',
    'open-knowledge-pack-worldbuilding': 'worldbuilding',
    'open-knowledge-pack-writing-pipeline': 'writing-workflow',
    'open-knowledge-pack-codebase-wiki': 'codebase-wiki',
    'open-knowledge-pack-knowledge-base': 'knowledge-base',
    'open-knowledge-pack-software-lifecycle': 'software-lifecycle',
    'open-knowledge-pack-entity-vault': 'personal-crm',
    'open-knowledge-pack-software-lifecycle-frame-a-proposal': 'frame-a-proposal',
    'open-knowledge-pack-software-lifecycle-record-a-decision': 'record-a-decision',
    'open-knowledge-pack-software-lifecycle-write-a-spec': 'write-a-spec',
    'open-knowledge-pack-software-lifecycle-review-a-design': 'review-a-design',
    'open-knowledge-pack-software-lifecycle-write-a-postmortem': 'write-a-postmortem',
    'open-knowledge-pack-knowledge-base-research': 'research-with-sources',
    'open-knowledge-pack-knowledge-base-consolidate': 'consolidate-notes',
  },
);

export const OPENKNOWLEDGE_SKILLS_REPO = 'inkeep/open-knowledge-skills';

export const OPENKNOWLEDGE_PLUGINS_REPO = 'inkeep/openknowledge-plugins';

export const OPENKNOWLEDGE_WRITE_SKILL_NAME = 'openknowledge-write-skill';

export const RESERVED_SKILL_NAME_PREFIXES = ['openknowledge', 'open-knowledge'] as const;

export function hasReservedSkillNamePrefix(name: string): boolean {
  return RESERVED_SKILL_NAME_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export const RETIRED_PROJECT_SKILL_NAME = 'open-knowledge';

export const RENAMED_BUILTIN_SKILLS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    ...(!ISOLATED_PROFILE
      ? {
          [RETIRED_PROJECT_SKILL_NAME]: RESERVED_PROJECT_SKILL_NAME,
          'open-knowledge-discovery': RESERVED_PROJECT_SKILL_NAME,
        }
      : {}),
    'open-knowledge-write-skill': OPENKNOWLEDGE_WRITE_SKILL_NAME,
  },
);

export function retiredBuiltinSkillNames(name: string): string[] {
  return Object.keys(RENAMED_BUILTIN_SKILLS).filter(
    (retired) => RENAMED_BUILTIN_SKILLS[retired] === name,
  );
}

export function renamedSkillName(name: string): string | undefined {
  return RENAMED_PACK_SKILLS[name] ?? RENAMED_BUILTIN_SKILLS[name];
}

export function isOpenKnowledgeWriteSkillName(name: string): boolean {
  return (
    name === OPENKNOWLEDGE_WRITE_SKILL_NAME ||
    RENAMED_BUILTIN_SKILLS[name] === OPENKNOWLEDGE_WRITE_SKILL_NAME
  );
}

export const OPENKNOWLEDGE_BUILTIN_SKILL_NAMES: ReadonlySet<string> = new Set([
  RESERVED_PROJECT_SKILL_NAME,
  OPENKNOWLEDGE_WRITE_SKILL_NAME,
  ...Object.keys(RENAMED_BUILTIN_SKILLS),
]);

const OPENKNOWLEDGE_PLUGINS_REPO_NAMES: ReadonlySet<string> = new Set([
  OPENKNOWLEDGE_PLUGINS_REPO,
  'inkeep/open-knowledge-plugins',
]);

export function isOpenKnowledgePluginsRepo(ownerRepo: string): boolean {
  return OPENKNOWLEDGE_PLUGINS_REPO_NAMES.has(ownerRepo.toLowerCase());
}

export function isOpenKnowledgeSkillRepo(ownerRepo: string): boolean {
  return (
    ownerRepo.toLowerCase() === OPENKNOWLEDGE_SKILLS_REPO || isOpenKnowledgePluginsRepo(ownerRepo)
  );
}

export function isRetiredPackListing(name: string, source: string): boolean {
  return name.startsWith(PACK_SKILL_PREFIX) && isOpenKnowledgeSkillsSource(source);
}

export const SKILL_REF_RE = /(^|[\s([])\/([a-z0-9][a-z0-9-]{1,63})(?=$|[\s.,;:!?)\]])/g;

const SKILL_REF_STOPLIST = new Set([
  'tmp',
  'usr',
  'etc',
  'var',
  'dev',
  'opt',
  'bin',
  'api',
  'home',
  'root',
]);

export function isSkillRefCandidate(slug: string): boolean {
  return !SKILL_REF_STOPLIST.has(slug);
}

const SKILL_REF_CODE_RE = /`\/([a-z0-9][a-z0-9-]{1,63})`/g;

export function extractSkillRefs(body: string): string[] {
  const out = new Set<string>();
  SKILL_REF_RE.lastIndex = 0;
  for (let m = SKILL_REF_RE.exec(body); m !== null; m = SKILL_REF_RE.exec(body)) {
    const slug = m[2] as string;
    if (isSkillRefCandidate(slug)) out.add(slug);
  }
  SKILL_REF_CODE_RE.lastIndex = 0;
  for (let m = SKILL_REF_CODE_RE.exec(body); m !== null; m = SKILL_REF_CODE_RE.exec(body)) {
    const slug = m[1] as string;
    if (isSkillRefCandidate(slug)) out.add(slug);
  }
  return [...out];
}

export function rewriteSkillRefs(body: string, from: string, to: string): string {
  if (from === to || !isSkillRefCandidate(from) || !body.includes(`/${from}`)) return body;
  SKILL_REF_RE.lastIndex = 0;
  const prose = body.replace(SKILL_REF_RE, (match, lead: string, slug: string) =>
    slug === from ? `${lead}/${to}` : match,
  );
  SKILL_REF_CODE_RE.lastIndex = 0;
  return prose.replace(SKILL_REF_CODE_RE, (match, slug: string) =>
    slug === from ? `\`/${to}\`` : match,
  );
}
