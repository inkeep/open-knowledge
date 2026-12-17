import {
  type ManagedArtifactScope,
  parseBrainSkillBundleDoc,
  parseGlobalSkillBundleDoc,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { locateServedSkillPath } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { useEffect, useRef } from 'react';
import { useManagedArtifactRetarget } from '@/components/ManagedArtifactProperties';
import { docNavigationTarget, machineSkillOpen } from '@/components/navigation-targets';
import { useOptionalPageList } from '@/components/PageListContext';
import { useDocumentContext } from '@/editor/DocumentContext';
import { docTabId, parseEditorTabId, skillFileTabId } from '@/editor/editor-tabs';
import {
  isOptimisticallyMoving,
  isSkillWritePending,
  pendingSkillWritesKey,
} from '@/lib/documents-events';
import { skillEntryFileLivePath, skillEntryLivePath } from '@/lib/managed-artifact-doc-name';
import { isSkillsListCurrent, useSkills } from './use-skills';

const NO_PAGES: ReadonlySet<string> = new Set();
const BRAIN_SKILL_COMPANION_DOC_RE = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)\/(.+)$/;

export function parseSkillTabPath(
  documentPath: string,
): { scope: ManagedArtifactScope; name: string; rel: string | null } | null {
  const brain = parseBrainSkillBundleDoc(documentPath);
  if (brain) return { scope: 'project', name: brain.name, rel: brain.rel };
  const global = parseGlobalSkillBundleDoc(documentPath);
  if (global) return { scope: 'global', name: global.name, rel: global.rel };
  const managed = parseManagedArtifactName(documentPath);
  if (managed?.kind === 'skill') {
    return { scope: managed.scope, name: managed.name, rel: managed.rel };
  }
  const companion = BRAIN_SKILL_COMPANION_DOC_RE.exec(documentPath);
  if (companion) {
    return { scope: 'project', name: companion[1] as string, rel: companion[2] as string };
  }
  return null;
}

export function tabIdsForSkill(
  openTabIds: ReadonlyArray<string>,
  scope: ManagedArtifactScope,
  name: string,
  host?: string,
): string[] {
  const inCopy = (tabHost: string | undefined) =>
    host === undefined || scope !== 'project' || tabHost === host;
  return openTabIds.filter((tabId) => {
    const tab = parseEditorTabId(tabId);
    if (tab.kind === 'skill-file')
      return tab.scope === scope && tab.name === name && inCopy(tab.host);
    if (tab.kind !== 'doc') return false;
    const skillTab = parseSkillTabPath(tab.documentPath);
    return (
      skillTab?.scope === scope &&
      skillTab.name === name &&
      inCopy(locateServedSkillPath(tab.documentPath)?.host)
    );
  });
}

export function tabIdsForSkillFile(
  openTabIds: ReadonlyArray<string>,
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath'>,
  filePath: string,
  host?: string,
): string[] {
  const livePath = skillEntryFileLivePath(skill, filePath);
  return openTabIds.filter((tabId) => {
    const tab = parseEditorTabId(tabId);
    if (tab.kind === 'skill-file')
      return (
        tab.scope === skill.scope &&
        tab.name === skill.name &&
        tab.path === filePath &&
        tab.host === host
      );
    return tab.kind === 'doc' && tab.documentPath === livePath;
  });
}

export function skillFileForPath(
  documentPath: string,
  skills: ReadonlyArray<SkillsListEntry>,
): { skill: SkillsListEntry; filePath: string } | null {
  const parsed = parseSkillTabPath(documentPath);
  if (!parsed || parsed.rel === null) return null;
  const skill = skills.find((s) => s.scope === parsed.scope && s.name === parsed.name);
  if (!skill || skill.managed) return null;
  const candidates =
    skill.scope === 'project' ? [`references/${parsed.rel}`] : (skill.filePaths ?? []);
  const filePath = candidates.find(
    (path) =>
      path.startsWith('references/') && skillEntryFileLivePath(skill, path) === documentPath,
  );
  return filePath === undefined ? null : { skill, filePath };
}

function skillWriteInFlight(scope: ManagedArtifactScope, name: string): boolean {
  return isOptimisticallyMoving(scope, name) || isSkillWritePending(scope, name);
}

export type SkillTabReconcileAction =
  | { kind: 'retarget'; fromDocumentPath: string; toDocumentPath: string }
  | { kind: 'close'; documentPath: string };

type ReconciledSkill = Pick<
  SkillsListEntry,
  'name' | 'scope' | 'path' | 'canonicalPath' | 'hostQualifier'
> & { readonly symlinkedHosts?: readonly string[] };

function movedAwayPath(documentPath: string, skill: ReconciledSkill): string | null {
  const bundle = parseBrainSkillBundleDoc(documentPath);
  if (skill.scope !== 'project' || bundle === null) return null;
  const host = locateServedSkillPath(documentPath)?.host;
  if (host === undefined || !(skill.symlinkedHosts ?? []).includes(host)) return null;
  const live =
    bundle.rel === null
      ? skillEntryLivePath(skill)
      : skillEntryFileLivePath(skill, `references/${bundle.rel}`);
  return live === documentPath ? null : live;
}

export function skillRootTabId(documentPath: string): string {
  const machine = machineSkillOpen(docNavigationTarget(documentPath, 'plain'));
  return machine === null ? docTabId(documentPath) : skillFileTabId(machine);
}

export function computeSkillTabReconcile(
  openTabIds: ReadonlyArray<string>,
  skills: ReadonlyArray<ReconciledSkill>,
  isBusy: (scope: ManagedArtifactScope, name: string) => boolean = skillWriteInFlight,
  isRenamedOnServer: (documentPath: string) => boolean = () => false,
  isListedDocument: (documentPath: string) => boolean = () => false,
): SkillTabReconcileAction[] {
  const present = new Map(skills.map((s) => [`${s.scope}\u0000${s.name}`, s]));
  const actions: SkillTabReconcileAction[] = [];
  const carried = new Set<string>();
  for (const documentPath of openTabIds) {
    const tab = parseSkillTabPath(documentPath);
    if (tab !== null && tab.rel === null) carried.add(`${tab.scope}\u0000${tab.name}`);
  }
  for (const documentPath of openTabIds) {
    const tab = parseSkillTabPath(documentPath);
    if (!tab) continue;
    const listed = present.get(`${tab.scope}\u0000${tab.name}`);
    if (listed !== undefined) {
      const toDocumentPath = movedAwayPath(documentPath, listed);
      if (
        toDocumentPath !== null &&
        !isBusy(tab.scope, tab.name) &&
        !isRenamedOnServer(documentPath)
      )
        actions.push({ kind: 'retarget', fromDocumentPath: documentPath, toDocumentPath });
      continue;
    }
    const otherScope: ManagedArtifactScope = tab.scope === 'project' ? 'global' : 'project';
    const moved = present.get(`${otherScope}\u0000${tab.name}`);
    if (tab.rel === null && moved !== undefined) {
      actions.push({
        kind: 'retarget',
        fromDocumentPath: documentPath,
        toDocumentPath: skillEntryLivePath(moved),
      });
    } else if (
      isBusy(tab.scope, tab.name) ||
      isRenamedOnServer(documentPath) ||
      (tab.scope === 'project' && isListedDocument(documentPath))
    ) {
    } else if (
      moved !== undefined &&
      !carried.has(`${tab.scope}\u0000${tab.name}`) &&
      !openTabIds.includes(skillRootTabId(skillEntryLivePath(moved)))
    ) {
      carried.add(`${tab.scope}\u0000${tab.name}`);
      actions.push({
        kind: 'retarget',
        fromDocumentPath: documentPath,
        toDocumentPath: skillEntryLivePath(moved),
      });
    } else {
      actions.push({ kind: 'close', documentPath });
    }
  }
  return actions;
}

export function useReconcileSkillTabs(): void {
  const { openTabs, closeDocument, providerPool } = useDocumentContext();
  const retarget = useManagedArtifactRetarget();
  const hasSkillTab = openTabs.some((documentPath) => parseSkillTabPath(documentPath) !== null);
  const skillsState = useSkills({ enabled: hasSkillTab });
  const pages = useOptionalPageList()?.pages ?? NO_PAGES;
  const lastSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (
      skillsState.status !== 'ready' ||
      skillsState.machinePending ||
      !isSkillsListCurrent(skillsState.generation)
    )
      return;
    const skills = skillsState.data;
    const signature = `${openTabs.join('\u0001')}\u0002${skills
      .map((s) => `${s.scope}\u0000${s.name}\u0000${s.path}\u0000${s.symlinkedHosts?.join(',')}`)
      .sort()
      .join(
        '\u0001',
      )}\u0002${pendingSkillWritesKey()}\u0002${skillsState.generation}\u0002${openTabs
      .filter((documentPath) => pages.has(documentPath))
      .join('\u0001')}`;
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;

    const actions = computeSkillTabReconcile(
      openTabs,
      skills,
      skillWriteInFlight,
      (documentPath) =>
        providerPool?.peek(documentPath)?.provider.document.getMap(LIFECYCLE_ROOT).get('status') ===
        'renamed',
      (documentPath) => pages.has(documentPath),
    );
    for (const action of actions) {
      if (action.kind === 'retarget') {
        retarget(action.fromDocumentPath, action.toDocumentPath);
      } else {
        closeDocument(action.documentPath);
      }
    }
  }, [skillsState, openTabs, retarget, closeDocument, providerPool, pages]);
}
