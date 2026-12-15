import type { SkillOrigin, SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { skillsShSkillLinks } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { useLingui } from '@lingui/react/macro';
import { useSkills } from '@/hooks/use-skills';
import { skillEntryFor } from '@/lib/skill-scope';
import { absoluteTime } from '@/lib/time-display';

function skillsShUrl(origin: SkillOrigin, localName: string): string | null {
  if (!origin.publisher) return null;
  return skillsShSkillLinks(origin.source, origin.skill ?? localName)?.listingUrl ?? null;
}

export function githubUrl(source: string): string | null {
  const s = source.trim();
  if (/^https?:\/\//i.test(s)) return s.includes('github.com') ? s.replace(/\.git$/, '') : null;
  if (/^(?:\.|\/|~|file:|git@)/.test(s)) return null;
  const m = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/.*)?$/.exec(s);
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

export function skillOriginUrl(origin: SkillOrigin, localName: string): string | null {
  return skillsShUrl(origin, localName) ?? origin.marketplaceUrl ?? githubUrl(origin.source);
}

export function useSkillOrigin({
  scope,
  name,
  path,
}: {
  scope: SkillScope;
  name: string;
  path?: string;
}): {
  origin: SkillOrigin | null;
  github: string | null;
  displaySource: string | null;
  importedTitle: string | null;
  modified: boolean;
  revertable: boolean;
  updatable: boolean;
} {
  const { t, i18n } = useLingui();
  const skillsState = useSkills();
  const entry =
    skillsState.status === 'ready' ? skillEntryFor(skillsState.data, scope, name, path) : undefined;
  const origin = entry?.origin ?? null;
  const adoptMatch = origin ? /^adopt:(.+)$/.exec(origin.source) : null;
  const harnessLabel = adoptMatch
    ? adoptMatch[1].charAt(0).toUpperCase() + adoptMatch[1].slice(1)
    : null;
  const modified = entry?.modified ?? false;

  const pluginMatch = origin
    ? (/\/plugins\/cache\/[^/]+\/([^/]+)\//.exec(origin.source) ??
      /\/plugins\/marketplaces\/([^/]+)\//.exec(origin.source))
    : null;
  const displaySource = origin
    ? harnessLabel
      ? t`From ${harnessLabel}`
      : pluginMatch
        ? t`From the ${pluginMatch[1]} plugin`
        : origin.source
    : null;
  const importedLabel = origin ? absoluteTime(origin.importedAt, i18n.locale, 'date') : null;

  return {
    origin,
    github: origin ? skillOriginUrl(origin, name) : null,
    displaySource,
    importedTitle: importedLabel ? t`Imported ${importedLabel}` : null,
    modified,
    revertable: entry?.revertable ?? false,
    updatable: scope === 'project' && origin !== null && harnessLabel === null,
  };
}
