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
import { skillEntryFileLiveDocName, skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import { isSkillsListCurrent, useSkills } from './use-skills';

const NO_PAGES: ReadonlySet<string> = new Set();
const BRAIN_SKILL_COMPANION_DOC_RE = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)\/(.+)$/;

export function parseSkillTabDocName(
  docName: string,
): { scope: ManagedArtifactScope; name: string; rel: string | null } | null {
  const brain = parseBrainSkillBundleDoc(docName);
  if (brain) return { scope: 'project', name: brain.name, rel: brain.rel };
  const global = parseGlobalSkillBundleDoc(docName);
  if (global) return { scope: 'global', name: global.name, rel: global.rel };
  const managed = parseManagedArtifactName(docName);
  if (managed?.kind === 'skill') {
    return { scope: managed.scope, name: managed.name, rel: managed.rel };
  }
  const companion = BRAIN_SKILL_COMPANION_DOC_RE.exec(docName);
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
    const skillTab = parseSkillTabDocName(tab.docName);
    return (
      skillTab?.scope === scope &&
      skillTab.name === name &&
      inCopy(locateServedSkillPath(tab.docName)?.host)
    );
  });
}

export function tabIdsForSkillFile(
  openTabIds: ReadonlyArray<string>,
  skill: Pick<SkillsListEntry, 'scope' | 'name' | 'path' | 'canonicalPath'>,
  filePath: string,
  host?: string,
): string[] {
  const liveDocName = skillEntryFileLiveDocName(skill, filePath);
  return openTabIds.filter((tabId) => {
    const tab = parseEditorTabId(tabId);
    if (tab.kind === 'skill-file')
      return (
        tab.scope === skill.scope &&
        tab.name === skill.name &&
        tab.path === filePath &&
        tab.host === host
      );
    return tab.kind === 'doc' && tab.docName === liveDocName;
  });
}

export function skillFileForDocName(
  docName: string,
  skills: ReadonlyArray<SkillsListEntry>,
): { skill: SkillsListEntry; filePath: string } | null {
  const parsed = parseSkillTabDocName(docName);
  if (!parsed || parsed.rel === null) return null;
  const skill = skills.find((s) => s.scope === parsed.scope && s.name === parsed.name);
  if (!skill || skill.managed) return null;
  const candidates =
    skill.scope === 'project' ? [`references/${parsed.rel}`] : (skill.filePaths ?? []);
  const filePath = candidates.find(
    (path) => path.startsWith('references/') && skillEntryFileLiveDocName(skill, path) === docName,
  );
  return filePath === undefined ? null : { skill, filePath };
}

function skillWriteInFlight(scope: ManagedArtifactScope, name: string): boolean {
  return isOptimisticallyMoving(scope, name) || isSkillWritePending(scope, name);
}

export type SkillTabReconcileAction =
  | { kind: 'retarget'; fromDocName: string; toDocName: string }
  | { kind: 'close'; docName: string };

type ReconciledSkill = Pick<
  SkillsListEntry,
  'name' | 'scope' | 'path' | 'canonicalPath' | 'hostQualifier'
> & { readonly symlinkedHosts?: readonly string[] };

function movedAwayDocName(docName: string, skill: ReconciledSkill): string | null {
  const bundle = parseBrainSkillBundleDoc(docName);
  if (skill.scope !== 'project' || bundle === null) return null;
  const host = locateServedSkillPath(docName)?.host;
  if (host === undefined || !(skill.symlinkedHosts ?? []).includes(host)) return null;
  const live =
    bundle.rel === null
      ? skillEntryLiveDocName(skill)
      : skillEntryFileLiveDocName(skill, `references/${bundle.rel}`);
  return live === docName ? null : live;
}

export function skillRootTabId(docName: string): string {
  const machine = machineSkillOpen(docNavigationTarget(docName, 'plain'));
  return machine === null ? docTabId(docName) : skillFileTabId(machine);
}

export function computeSkillTabReconcile(
  openTabIds: ReadonlyArray<string>,
  skills: ReadonlyArray<ReconciledSkill>,
  isBusy: (scope: ManagedArtifactScope, name: string) => boolean = skillWriteInFlight,
  isRenamedOnServer: (docName: string) => boolean = () => false,
  isListedDocument: (docName: string) => boolean = () => false,
): SkillTabReconcileAction[] {
  const present = new Map(skills.map((s) => [`${s.scope}\u0000${s.name}`, s]));
  const actions: SkillTabReconcileAction[] = [];
  const carried = new Set<string>();
  for (const docName of openTabIds) {
    const tab = parseSkillTabDocName(docName);
    if (tab !== null && tab.rel === null) carried.add(`${tab.scope}\u0000${tab.name}`);
  }
  for (const docName of openTabIds) {
    const tab = parseSkillTabDocName(docName);
    if (!tab) continue;
    const listed = present.get(`${tab.scope}\u0000${tab.name}`);
    if (listed !== undefined) {
      const toDocName = movedAwayDocName(docName, listed);
      if (toDocName !== null && !isBusy(tab.scope, tab.name) && !isRenamedOnServer(docName))
        actions.push({ kind: 'retarget', fromDocName: docName, toDocName });
      continue;
    }
    const otherScope: ManagedArtifactScope = tab.scope === 'project' ? 'global' : 'project';
    const moved = present.get(`${otherScope}\u0000${tab.name}`);
    if (tab.rel === null && moved !== undefined) {
      actions.push({
        kind: 'retarget',
        fromDocName: docName,
        toDocName: skillEntryLiveDocName(moved),
      });
    } else if (
      isBusy(tab.scope, tab.name) ||
      isRenamedOnServer(docName) ||
      (tab.scope === 'project' && isListedDocument(docName))
    ) {
    } else if (
      moved !== undefined &&
      !carried.has(`${tab.scope}\u0000${tab.name}`) &&
      !openTabIds.includes(skillRootTabId(skillEntryLiveDocName(moved)))
    ) {
      carried.add(`${tab.scope}\u0000${tab.name}`);
      actions.push({
        kind: 'retarget',
        fromDocName: docName,
        toDocName: skillEntryLiveDocName(moved),
      });
    } else {
      actions.push({ kind: 'close', docName });
    }
  }
  return actions;
}

export function useReconcileSkillTabs(): void {
  const { openTabs, closeDocument, providerPool } = useDocumentContext();
  const retarget = useManagedArtifactRetarget();
  const hasSkillTab = openTabs.some((docName) => parseSkillTabDocName(docName) !== null);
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
      .filter((docName) => pages.has(docName))
      .join('\u0001')}`;
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;

    const actions = computeSkillTabReconcile(
      openTabs,
      skills,
      skillWriteInFlight,
      (docName) =>
        providerPool?.peek(docName)?.provider.document.getMap(LIFECYCLE_ROOT).get('status') ===
        'renamed',
      (docName) => pages.has(docName),
    );
    for (const action of actions) {
      if (action.kind === 'retarget') {
        retarget(action.fromDocName, action.toDocName);
      } else {
        closeDocument(action.docName);
      }
    }
  }, [skillsState, openTabs, retarget, closeDocument, providerPool, pages]);
}
