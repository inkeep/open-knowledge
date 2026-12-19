import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  isExternalSkillPath,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { locateServedSkillPath } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { EntityName } from '@/components/entity-name';
import { docNavigationTarget, hashFromDocNavigationTarget } from '@/components/navigation-targets';
import { PropertyPanel } from '@/components/PropertyPanel';
import { SkillProperties } from '@/components/SkillProperties';
import { useDocumentContext } from '@/editor/DocumentContext';
import { documentPathForTabId, parseEditorTabId, skillFileTabId } from '@/editor/editor-tabs';
import { useSkills, whenSkillsListContains } from '@/hooks/use-skills';
import { replaceHashWithoutNavigation } from '@/lib/doc-hash';
import {
  beginSkillRelocation,
  beginSkillWrite,
  endSkillRelocation,
  endSkillWrite,
} from '@/lib/documents-events';
import { parseBrainSkillContentPath, skillLivePath } from '@/lib/managed-artifact-doc-name';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { skillCopyHost, skillEntryFor } from '@/lib/skill-scope';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { moveSkill } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

export function ManagedArtifactProperties({
  documentPath,
  provider,
}: {
  documentPath: string;
  provider: HocuspocusProvider;
}) {
  const parsed = parseManagedArtifactName(documentPath);
  if (parsed?.kind === 'skill') {
    if (parsed.rel !== null) {
      return <PropertyPanel provider={provider} />;
    }
    return <SkillPropertiesPanel provider={provider} scope={parsed.scope} name={parsed.name} />;
  }
  const brainSkillName = parseBrainSkillContentPath(documentPath);
  if (brainSkillName) {
    return (
      <SkillPropertiesPanel
        provider={provider}
        scope="project"
        name={brainSkillName}
        path={documentPath}
      />
    );
  }
  if (isExternalSkillPath(documentPath)) {
    return <PropertyPanel provider={provider} />;
  }
  return null;
}

export function useManagedArtifactRetarget(): (
  fromDocumentPath: string,
  toDocumentPath: string,
  opts?: {
    sourceWasActive?: boolean;
  },
) => void {
  const { openTarget, closeDocument, activePath, openTabs, documentViewOf } = useDocumentContext();
  return (fromDocumentPath, toDocumentPath, opts) => {
    if (fromDocumentPath === toDocumentPath) return;
    const view =
      documentViewOf(fromDocumentPath) === 'studio' ? 'studio' : documentViewOf(toDocumentPath);
    const dest = docNavigationTarget(toDocumentPath, view);
    if (activePath === fromDocumentPath || opts?.sourceWasActive === true) {
      openTarget(dest, { tabBehavior: 'replace-active', disposition: 'preview' });
      replaceHashWithoutNavigation(hashFromDocNavigationTarget(dest), 'preview');
    } else if (openTabs.some((id) => documentPathForTabId(id) === fromDocumentPath)) {
      openTarget(dest);
      closeDocument(fromDocumentPath);
    }
  };
}

export function useSkillFileTabRetarget(): (
  from: { scope: SkillScope; name: string; path?: string; host?: string },
  to: { name: string; path?: string },
) => void {
  const { remapTabIds } = useDocumentContext();
  return (from, to) => {
    remapTabIds((tabId) => {
      const tab = parseEditorTabId(tabId);
      if (tab.kind !== 'skill-file' || tab.scope !== from.scope || tab.name !== from.name)
        return tabId;
      if (from.path !== undefined && tab.path !== from.path) return tabId;
      if (from.host !== undefined && tab.host !== from.host) return tabId;
      return skillFileTabId({
        scope: tab.scope,
        name: to.name,
        path: to.path ?? tab.path,
        ...(tab.host === undefined ? {} : { host: tab.host }),
      });
    });
  };
}

export function useRenameSkill(): (
  skill: { scope: SkillScope; name: string; host?: string },
  next: string,
) => Promise<Awaited<ReturnType<typeof moveSkill>>> {
  const retarget = useManagedArtifactRetarget();
  const retargetSkillFiles = useSkillFileTabRetarget();
  const { activePath } = useDocumentContext();
  return async (skill, next) => {
    const sourceWasActive =
      activePath != null &&
      (activePath === skillLivePath(skill.scope, skill.name) ||
        (skill.scope === 'project' &&
          parseBrainSkillContentPath(activePath) === skill.name &&
          (skill.host === undefined || locateServedSkillPath(activePath)?.host === skill.host)));
    const requestScope = skill.scope === 'project' ? takeBrainRequestScope() : undefined;
    const signal = requestScope?.signal;
    beginSkillRelocation(skill.scope, skill.name);
    beginSkillWrite(skill.scope, next);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      endSkillRelocation(skill.scope, skill.name);
      endSkillWrite(skill.scope, next);
    };
    signal?.addEventListener('abort', release, { once: true });
    let result: Awaited<ReturnType<typeof moveSkill>>;
    try {
      result = await moveSkill(
        {
          scope: skill.scope,
          fromName: skill.name,
          toName: next,
          ...(skill.host === undefined ? {} : { host: skill.host }),
        },
        requestScope,
      );
    } catch (err) {
      release();
      throw err;
    }
    if (signal?.aborted) return result;
    if (!result.ok) {
      release();
      toast.show({
        title: result.noticeTitle,
        description: result.noticeDescription,
        tone: 'error',
      });
      return result;
    }
    const renamed = <EntityName>{next}</EntityName>;
    const title =
      result.outcome === 'unfinished' ? result.noticeTitle : <Trans>Renamed to {renamed}</Trans>;
    if (result.warnings.length > 0) {
      toast.show({
        title,
        tone: 'warning',
        description: result.warnings.join(' '),
        lifetime: { kind: 'timed', ms: 30_000 },
      });
    } else {
      toast.show({ title, tone: result.outcome === 'unfinished' ? 'warning' : 'success' });
    }
    const toDoc =
      skill.scope === 'project' && result.to !== undefined
        ? `${result.to.replace(/\/+$/, '')}/${SKILL_MD_PATH}`
        : skillLivePath(skill.scope, next);
    const fromDoc =
      skill.scope === 'project' && result.to !== undefined
        ? `${result.to.split('/').slice(0, -1).join('/')}/${skill.name}/${SKILL_MD_PATH}`
        : skillLivePath(skill.scope, skill.name);
    try {
      retarget(fromDoc, toDoc, { sourceWasActive });
      retargetSkillFiles(
        {
          scope: skill.scope,
          name: skill.name,
          ...(skill.host === undefined ? {} : { host: skill.host }),
        },
        { name: next },
      );
    } catch (err) {
      console.error('[skill-rename] retarget failed after a successful rename', err);
    }
    void whenSkillsListContains(skill.scope, next, undefined, signal).then(release);
    return result;
  };
}

function SkillPropertiesPanel({
  provider,
  scope,
  name,
  path,
}: {
  provider: HocuspocusProvider;
  scope: SkillScope;
  name: string;
  path?: string;
}) {
  const renameSkill = useRenameSkill();
  const skillsState = useSkills();
  const [renameError, setRenameError] = useState<string | null>(null);

  async function handleRename(next: string) {
    setRenameError(null);
    const entry = skillEntryFor(
      skillsState.status === 'ready' ? skillsState.data : undefined,
      scope,
      name,
      path,
    );
    const host = scope === 'project' && entry !== undefined ? skillCopyHost(entry) : undefined;
    const result = await renameSkill(
      { scope, name, ...(host === undefined ? {} : { host }) },
      next,
    );
    if (!result.ok) setRenameError(result.error);
  }

  return (
    <SkillProperties
      provider={provider}
      scope={scope}
      name={name}
      path={path}
      onRename={handleRename}
      nameError={renameError}
    />
  );
}
