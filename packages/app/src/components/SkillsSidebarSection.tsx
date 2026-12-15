// oxlint-disable ok/no-raw-error-toast -- pre-rule backlog: toasts here show raw error text; delete this line once the file maps each failure to written copy. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-error-toast

import { externalSkillLiveDocName } from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { CatalogSkill } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { catalogRawScopeToOkScope } from '@inkeep/openknowledge-core/skills-catalog/scope';
import { Trans } from '@lingui/react/macro';
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EntityName } from '@/components/entity-name';
import type { AddSkillTab } from '@/components/ImportSkillDialog';
import { NewSkillDialog } from '@/components/NewSkillDialog';
import {
  docNavigationTarget,
  hashFromDocNavigationTarget,
  skillFileNavigationTarget,
} from '@/components/navigation-targets';
import { SkillsTree } from '@/components/SkillsTree';
import { useSkillActions } from '@/components/skill-actions';
import { Button } from '@/components/ui/base-button';
import { SidebarGroup, SidebarGroupContent } from '@/components/ui/base-sidebar';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import { findLocalSkillPreviewTabId } from '@/editor/editor-tabs';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import { useCreateBlankSkill } from '@/hooks/use-create-blank-skill';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { useOpenSkillForEdit } from '@/hooks/use-open-skill-for-edit';
import { useSkills } from '@/hooks/use-skills';
import { machineSkillsHidden, useDetectedSkillsEditable } from '@/lib/device-skills';
import {
  hashFromSkillFile,
  hashFromSkillPreview,
  pushHashWithoutNavigation,
  type SkillPreviewHashTarget,
} from '@/lib/doc-hash';
import { subscribeToSkillsChanged } from '@/lib/documents-events';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { skillEntryFileLiveDocName, skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import {
  isGlobalSkillFork,
  SKILL_SCOPE_ORDER,
  skillDir,
  skillNameSetsByScope,
  useSkillScopeDescriptions,
  useSkillScopeLabels,
} from '@/lib/skill-scope';
import { createSkillSortComparator, SKILL_MD_PATH } from '@/lib/skill-sort';
import { listDetectedSkills } from '@/lib/skills-api';
import { buildSkillsTreePaths, detectedId, isSkillDocActive } from '@/lib/skills-tree-paths';
import { toast } from '@/lib/toast';
import { useSettingValue } from '@/settings/root/use-setting';

const ImportSkillDialog = lazyWithPreload(() =>
  import('@/components/ImportSkillDialog').then((m) => ({ default: m.ImportSkillDialog })),
);

export function SkillsSidebarSection({ dockExpanded = false }: { dockExpanded?: boolean } = {}) {
  const state = useSkills();
  const detectedEditable = useDetectedSkillsEditable();
  const machineHidden = machineSkillsHidden();
  const { openTarget, activeDocName, activeTarget, openTabs, activateTab } = useDocumentContext();
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const tabDisposition = previewOpenDisposition(previewTabsEnabled);

  const openSkill = useOpenSkill();
  const openSkillForEdit = useOpenSkillForEdit();
  const actions = useSkillActions();
  const { canEdit } = useDocumentAccess();
  const scopeLabel = useSkillScopeLabels();
  const scopeDescription = useSkillScopeDescriptions();

  const skills = state.status === 'ready' ? state.data : [];
  const nameSets = skillNameSetsByScope(skills);
  const [userExpanded, setUserExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const { createBlank, creating } = useCreateBlankSkill();
  const [addSkill, setAddSkill] = useState<{ scope: SkillScope; tab: AddSkillTab } | null>(null);
  const [newSkillScope, setNewSkillScope] = useState<SkillScope | null>(null);

  const [detected, setDetected] = useState<CatalogSkill[] | null>(null);
  const [detectedFilesById, setDetectedFilesById] = useState<Record<string, readonly string[]>>({});
  useEffect(() => {
    if (!dockExpanded || machineHidden) return;
    let alive = true;
    const load = () => {
      void listDetectedSkills().then((r) => {
        if (!alive) return;
        if (r.ok) setDetected(r.skills);
        else {
          console.warn('[skills-sidebar] listDetectedSkills failed:', r);
          setDetected([]);
        }
      });
    };
    load();
    const unsub = subscribeToSkillsChanged(load);
    return () => {
      alive = false;
      unsub();
    };
  }, [dockExpanded, machineHidden]);

  const sharedNameKeys = new Set<string>();
  {
    const seen = new Set<string>();
    for (const s of skills) {
      const k = `${s.scope}:${s.name}`;
      if (seen.has(k)) sharedNameKeys.add(k);
      seen.add(k);
    }
  }
  const hostQualifierOf = (s: SkillsListEntry): string | undefined =>
    sharedNameKeys.has(`${s.scope}:${s.name}`) ? s.hosts[0] : undefined;
  const skillRowKey = (s: SkillsListEntry): string =>
    `${s.scope}:${s.name}:${hostQualifierOf(s) ?? ''}`;

  const filesByKey: Record<string, readonly { path: string }[]> = Object.fromEntries(
    skills.map((s) => [skillRowKey(s), (s.filePaths ?? []).map((path) => ({ path }))]),
  );

  const sectionRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const restoringRef = useRef(false);
  useEffect(() => {
    if (!dockExpanded) return;
    const scroller = sectionRef.current?.closest<HTMLElement>(DOCK_SCROLLER_SELECTOR);
    if (!scroller) return;
    const onScroll = () => {
      if (!restoringRef.current) lastScrollTopRef.current = scroller.scrollTop;
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [dockExpanded]);

  if (!dockExpanded) {
    return null;
  }

  const openSkillDoc = (docName: string) => {
    const target = docNavigationTarget(docName, 'studio');
    openTarget(target, { disposition: tabDisposition });
    const hash = hashFromDocNavigationTarget(target);
    if (hash !== null) pushHashWithoutNavigation(hash, tabDisposition);
  };
  const readsOverHttp = (skill: SkillsListEntry): boolean => skill.scope === 'global';
  const openSkillMd = (skill: SkillsListEntry) => {
    if (isGlobalSkillFork(skill)) {
      openPreviewReplacing({
        flavor: 'detected',
        source: skill.path,
        name: skill.name,
        subtitle: skill.hostQualifier ?? '',
        level: 'global',
      });
      return;
    }
    if (readsOverHttp(skill)) {
      openFile(skill, SKILL_MD_PATH);
      return;
    }
    openSkill(skill.scope, skill.name, {
      replaceActive: previewTabsEnabled,
      ...(skill.path ? { path: skill.path } : {}),
      ...(skill.hostQualifier !== undefined ? { host: skill.hostQualifier } : {}),
    });
  };
  const openPreviewReplacing = (target: SkillPreviewHashTarget) => {
    if (target.flavor !== 'explore' && target.level) {
      const existing = findLocalSkillPreviewTabId(
        openTabs,
        target.flavor,
        target.name,
        target.subtitle ?? '',
        target.level,
      );
      if (existing) {
        activateTab(existing);
        pushHashWithoutNavigation(hashFromSkillPreview(target), tabDisposition);
        return;
      }
    }
    openTarget(
      {
        kind: 'skill-preview' as const,
        target: `${target.flavor}/${target.source}/${target.name}`,
        flavor: target.flavor,
        source: target.source,
        name: target.name,
        subtitle: target.subtitle,
        level: target.level,
        path: target.path,
      },
      { disposition: tabDisposition },
    );
    pushHashWithoutNavigation(hashFromSkillPreview(target), tabDisposition);
  };
  const openManaged = (skill: SkillsListEntry) => {
    openPreviewReplacing({
      flavor: 'builtin',
      source: skillDir(skill.absolutePath ?? skill.path),
      name: skill.name,
      subtitle: '',
      level: skill.scope,
    });
  };
  const openFile = (skill: SkillsListEntry, filePath: string) => {
    const dot = filePath.lastIndexOf('.');
    const ext = dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : '';
    if (!skill.managed && !readsOverHttp(skill) && (ext === 'md' || ext === 'mdx')) {
      openSkillDoc(skillEntryFileLiveDocName(skill, filePath));
      return;
    }
    const host = hostQualifierOf(skill);
    openTarget(
      skillFileNavigationTarget({
        scope: skill.scope,
        name: skill.name,
        path: filePath,
        ...(host ? { host } : {}),
      }),
      { disposition: tabDisposition },
    );
    pushHashWithoutNavigation(
      hashFromSkillFile({
        scope: skill.scope,
        name: skill.name,
        path: filePath,
        ...(host ? { host } : {}),
      }),
      tabDisposition,
    );
  };
  const isPreviewActiveFor = (name: string, scope: SkillScope, path?: string): boolean =>
    activeTarget?.kind === 'skill-preview' &&
    activeTarget.name === name &&
    activeTarget.level === scope &&
    activeTarget.path === path;
  const isFileActive = (skill: SkillsListEntry, filePath: string): boolean => {
    const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
    if (!skill.managed && !readsOverHttp(skill) && (ext === 'md' || ext === 'mdx')) {
      return activeDocName === skillEntryFileLiveDocName(skill, filePath);
    }
    return (
      (activeTarget?.kind === 'skill-file' &&
        activeTarget.scope === skill.scope &&
        activeTarget.name === skill.name &&
        activeTarget.path === filePath) ||
      isPreviewActiveFor(skill.name, skill.scope, filePath)
    );
  };
  const isSkillMdActive = (skill: SkillsListEntry): boolean =>
    (readsOverHttp(skill) && isFileActive(skill, SKILL_MD_PATH)) ||
    isSkillDocActive({
      activeTargetKind: activeTarget?.kind,
      activeDocName,
      openTabs,
      docName: skillEntryLiveDocName(skill),
    }) ||
    isPreviewActiveFor(skill.name, skill.scope);

  const ensureDetectedFiles = (s: CatalogSkill, source: string) => {
    const id = detectedId(s);
    if (detectedFilesById[id] !== undefined) return;
    setDetectedFilesById((prev) => ({
      ...prev,
      [id]: s.files.references.map((file) => file.slice(source.length + 1)),
    }));
  };
  const openDetected = (s: CatalogSkill, sub?: string) => {
    const source = skillDir(s.files.skillMd);
    ensureDetectedFiles(s, source);
    const rel = sub && sub !== SKILL_MD_PATH ? sub : undefined;
    const trapped =
      s.provenance.plugin !== undefined || !detectedEditable
        ? 'detected'
        : s.outsideProject
          ? 'foreign'
          : null;
    const preview = (flavor: 'detected' | 'foreign') =>
      openPreviewReplacing({
        flavor,
        source,
        name: s.name,
        subtitle: s.sourceHarness ?? '',
        level: catalogRawScopeToOkScope(s.provenance.scope),
        ...(rel !== undefined ? { path: sub } : {}),
      });
    if (trapped !== null) {
      preview(trapped);
      return;
    }
    void openSkillForEdit(s.name, source, { replaceActive: previewTabsEnabled, rel }).then((r) => {
      if (r.ok) return;
      if (r.excludedFromProject === true) {
        preview('detected');
        toast.show({ title: r.error, tone: 'info' });
        return;
      }
      const skillName = <EntityName>{s.name}</EntityName>;
      const detail = <>{r.error}</>;
      toast.show({
        title: (
          <Trans>
            Couldn't open {skillName} for editing: {detail}
          </Trans>
        ),
        tone: 'error',
      });
    });
  };

  const labelToScope = new Map(SKILL_SCOPE_ORDER.map((s) => [scopeLabel[s], s] as const));
  const { paths, expanded, activePath, skillByPrefix, detectedByPrefix, groupByPrefix } =
    buildSkillsTreePaths({
      skills,
      detected,
      scopeLabel,
      filesByKey,
      detectedFilesById,
      userExpanded,
      hostQualifierOf,
      rowKeyFor: skillRowKey,
      isSkillMdActive,
      isFileActive,
      isDetectedActive: (s) =>
        activeDocName === externalSkillLiveDocName(s.name) ||
        isPreviewActiveFor(s.name, catalogRawScopeToOkScope(s.provenance.scope)),
      ...(machineHidden ? { scopes: ['project'] } : {}),
    });

  const skillSort = createSkillSortComparator(
    labelToScope,
    detectedByPrefix,
    groupByPrefix,
    skillByPrefix,
  );

  const skillsLoading = state.status === 'loading';
  const treeLayoutKey = JSON.stringify([machineHidden, scopeLabel.project, scopeLabel.global]);

  return (
    <SidebarGroup ref={sectionRef} className="px-0">
      <SidebarGroupContent>
        {skillsLoading ? (
          <div
            className="flex items-center gap-2 px-3 py-1.5 text-muted-foreground text-xs"
            data-testid="skills-loading"
            role="status"
            aria-live="polite"
          >
            <Spinner className="size-3.5" aria-hidden />
            <Trans>Loading skills</Trans>
          </div>
        ) : null}
        {state.status === 'error' ? (
          <div
            role="alert"
            className="flex items-center gap-2 px-3 py-1.5 text-destructive text-xs"
          >
            <span>
              <Trans>Couldn't load skills.</Trans>
            </span>
            <Button type="button" size="sm" variant="outline" onClick={state.refresh}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
        {state.machineError && !machineHidden ? (
          <div
            role="alert"
            className="flex items-center gap-2 px-3 py-1.5 text-destructive text-xs"
          >
            <span>
              <Trans>Couldn't load Global skills.</Trans>
            </span>
            <Button type="button" size="sm" variant="outline" onClick={state.refresh}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
        <TreeScrollKeeper
          key={`keep::${treeLayoutKey}`}
          sectionRef={sectionRef}
          lastScrollTopRef={lastScrollTopRef}
          restoringRef={restoringRef}
        />
        <SkillsTree
          key={treeLayoutKey}
          paths={paths}
          activePath={activePath}
          initialExpandedPaths={expanded}
          onExpandedChange={setUserExpanded}
          sort={skillSort}
          skillByPrefix={skillByPrefix}
          detectedByPrefix={detectedByPrefix}
          groupByPrefix={groupByPrefix}
          labelToScope={labelToScope}
          scopeDescription={scopeDescription}
          existingNames={nameSets}
          actions={actions}
          onOpenSkillMd={openSkillMd}
          onOpenFile={openFile}
          onOpenDetected={openDetected}
          onOpenManaged={openManaged}
          onNewSkill={(scope) => setNewSkillScope(scope)}
          onAddSkill={(scope, tab) => setAddSkill({ scope, tab })}
        />
        {state.status === 'ready' &&
        skills.length === 0 &&
        (machineHidden || (detected?.length === 0 && !state.machinePending)) ? (
          <div
            className="flex flex-col items-center gap-3 px-3 py-6"
            data-testid="skills-empty-state"
          >
            <p className="select-none text-center text-muted-foreground text-sm">
              <Trans>No skills yet.</Trans>
            </p>
            {canEdit ? (
              <div className="flex flex-wrap justify-center gap-x-1">
                <Button
                  variant="link"
                  size="sm"
                  className="font-mono uppercase"
                  onClick={() => setNewSkillScope('project')}
                >
                  <Trans>New skill</Trans>
                </Button>
                <Button
                  variant="link"
                  size="sm"
                  className="font-mono uppercase"
                  onClick={() => setAddSkill({ scope: 'project', tab: 'skills-sh' })}
                >
                  <Trans>Explore skills</Trans>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </SidebarGroupContent>
      {newSkillScope !== null ? (
        <NewSkillDialog
          open
          scope={newSkillScope}
          existingNames={nameSets[newSkillScope]}
          busy={creating}
          onOpenChange={(open) => {
            if (!open) setNewSkillScope(null);
          }}
          onCreate={({ name, description }) => {
            const scope = newSkillScope;
            void createBlank(scope, { name, description }).then((created) => {
              if (created) setNewSkillScope(null);
            });
          }}
        />
      ) : null}
      {actions.dialogs}
      {addSkill !== null ? (
        <Suspense fallback={null}>
          <ImportSkillDialog
            defaultScope={addSkill.scope}
            defaultTab={addSkill.tab}
            open
            onOpenChange={(open) => {
              if (!open) setAddSkill(null);
            }}
            onImported={({ scope, name }) => {
              setAddSkill(null);
              openSkill(scope, name);
            }}
          />
        </Suspense>
      ) : null}
    </SidebarGroup>
  );
}

const DOCK_SCROLLER_SELECTOR = '[data-slot="collapsible-content"]';

function TreeScrollKeeper({
  sectionRef,
  lastScrollTopRef,
  restoringRef,
}: {
  sectionRef: React.RefObject<HTMLDivElement | null>;
  lastScrollTopRef: React.RefObject<number>;
  restoringRef: React.RefObject<boolean>;
}) {
  useLayoutEffect(() => {
    const saved = lastScrollTopRef.current;
    if (saved <= 0) return;
    const scroller = sectionRef.current?.closest<HTMLElement>(DOCK_SCROLLER_SELECTOR);
    if (!scroller) return;
    restoringRef.current = true;
    const deadline = Date.now() + 1000;
    let raf = 0;
    const tick = () => {
      if (scroller.scrollHeight - scroller.clientHeight >= saved) {
        scroller.scrollTop = saved;
        restoringRef.current = false;
        return;
      }
      if (Date.now() < deadline) {
        raf = requestAnimationFrame(tick);
        return;
      }
      lastScrollTopRef.current = Math.min(
        saved,
        Math.max(0, scroller.scrollHeight - scroller.clientHeight),
      );
      restoringRef.current = false;
    };
    tick();
    return () => {
      cancelAnimationFrame(raf);
      restoringRef.current = false;
    };
  }, [sectionRef, lastScrollTopRef, restoringRef]);
  return null;
}
