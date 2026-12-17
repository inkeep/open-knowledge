import { createElement, Fragment } from 'react';
// oxlint-disable ok/no-raw-error-toast -- pre-rule backlog: toasts here show raw error text; delete this line once the file maps each failure to written copy. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-error-toast

import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { renderEntityName } from '@/components/entity-name';
import { useDocumentContext } from '@/editor/DocumentContext';
import { flattenWorkspaceTabs, focusedPane } from '@/editor/editor-panes';
import { parseEditorTabId } from '@/editor/editor-tabs';
import {
  parseSkillTabPath,
  skillRootTabId,
  tabIdsForSkill,
} from '@/hooks/use-reconcile-skill-tabs';
import { useSkills } from '@/hooks/use-skills';
import {
  beginOptimisticSkillMove,
  beginSkillRelocation,
  endOptimisticSkillMove,
  endSkillRelocation,
} from '@/lib/documents-events';
import { skillLivePath } from '@/lib/managed-artifact-doc-name';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { skillCopyHost, skillScopeLabel } from '@/lib/skill-scope';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import {
  type MoveSkillScopeResult,
  moveSkillScope,
  skillMoveRetainedCopyToast,
} from '@/lib/skills-api';
import { toast } from '@/lib/toast';

type SkillMoveSource = Pick<SkillsListEntry, 'scope' | 'name'> | SkillsListEntry;

type MoveTabPorts = Pick<
  ReturnType<typeof useDocumentContext>,
  'getCommittedWorkspace' | 'remapTabIds'
>;

function isSkillRoot(tabId: string): boolean {
  const tab = parseEditorTabId(tabId);
  return tab.kind === 'skill-file'
    ? tab.path === SKILL_MD_PATH
    : tab.kind === 'doc' && parseSkillTabPath(tab.documentPath)?.rel === null;
}

function followConfirmedMove(ports: MoveTabPorts, skill: SkillMoveSource, destination: string) {
  const workspace = ports.getCommittedWorkspace();
  const focused = focusedPane(workspace);
  const active = focused.activeTabId;
  const entry = 'path' in skill ? skill : undefined;
  const host = entry && skillCopyHost(entry);
  const matching = tabIdsForSkill(flattenWorkspaceTabs(workspace), skill.scope, skill.name, host);
  const sourceHosts = entry?.hosts ?? [];
  const eligible = matching.filter((tabId) => {
    if (skill.scope !== 'global') return true;
    const tab = parseEditorTabId(tabId);
    if (tab.kind === 'skill-file') return tab.host === undefined || sourceHosts.includes(tab.host);
    if (tab.kind !== 'doc') return false;
    const doc = parseManagedArtifactName(tab.documentPath);
    return doc !== null && (doc.host === null || sourceHosts.includes(doc.host));
  });
  if (eligible.length === 0) return;
  const sources = new Set(eligible);
  const wasActive = active !== null && sources.has(active);
  const existing = focused.openTabs.includes(destination)
    ? focused
    : workspace.panes.find((pane) => pane.openTabs.includes(destination));
  const preferred = wasActive ? active : (eligible.find(isSkillRoot) ?? eligible[0]);
  ports.remapTabIds(
    (id) => {
      if (!sources.has(id)) return id;
      return !existing && id === preferred ? destination : null;
    },
    {
      preservePreview: true,
      activateTab: existing && wasActive ? { paneId: existing.id, tabId: destination } : undefined,
    },
  );
}

async function moveSkillScopeAndFollowTab({
  skill,
  toScope,
  requestScope,
  optimistic,
  tabs,
}: {
  tabs: MoveTabPorts;
  skill: SkillMoveSource;
  toScope: SkillScope;
  requestScope: BrainRequestScope;
  optimistic: boolean;
}): Promise<MoveSkillScopeResult> {
  const { scope, name } = skill;
  const { signal } = requestScope;
  const input = { name, fromScope: scope, toScope };
  if (signal.aborted) return moveSkillScope(input, requestScope);

  beginSkillRelocation(scope, name);
  if (optimistic) beginOptimisticSkillMove(scope, name);
  const release = () => {
    if (optimistic) endOptimisticSkillMove(scope, name);
    endSkillRelocation(scope, name);
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const result = await moveSkillScope(input, requestScope);
    if (result.ok && !signal.aborted) {
      const documentPath =
        result.scope === 'project' && result.path !== undefined
          ? `${result.path.replace(/\/+$/, '')}/${SKILL_MD_PATH}`
          : skillLivePath(result.scope, name);
      try {
        followConfirmedMove(tabs, skill, skillRootTabId(documentPath));
      } catch (err) {
        console.error('[skill-move-scope] retarget failed after a successful move', err);
      }
    }
    return result;
  } finally {
    signal.removeEventListener('abort', release);
    if (!signal.aborted) release();
  }
}

export function useMoveSkillScopeAndFollowTab({
  optimistic = false,
  listedSkills,
}: {
  optimistic?: boolean;
  listedSkills: readonly SkillsListEntry[];
}): (
  skill: SkillMoveSource,
  toScope: SkillScope,
  requestScope: BrainRequestScope,
) => Promise<MoveSkillScopeResult> {
  const tabs = useDocumentContext();
  return (skill, toScope, requestScope) => {
    const { scope, name } = skill;
    const source =
      scope === 'project' && 'path' in skill
        ? skill
        : (listedSkills.find(
            (entry) =>
              entry.scope === scope && entry.name === name && entry.hostQualifier === undefined,
          ) ?? { scope, name });
    return moveSkillScopeAndFollowTab({
      skill: source,
      toScope,
      requestScope,
      optimistic,
      tabs,
    });
  };
}

export function useMoveSkillScope(): (
  skill: { scope: SkillScope; name: string },
  toScope: SkillScope,
) => Promise<boolean> {
  const { t } = useLingui();
  const skillsState = useSkills();
  const moveAndFollowTab = useMoveSkillScopeAndFollowTab({
    optimistic: true,
    listedSkills: skillsState.status === 'ready' ? skillsState.data : [],
  });
  const hold = useWriteHoldNotice('edit');
  return async (skill, toScope) => {
    if (toScope === skill.scope) return false;
    if (hold !== null) {
      toast.show({ title: t`Couldn't move skill: ${hold.reason}`, tone: 'error' });
      return false;
    }
    const requestScope = takeBrainRequestScope();
    const result = await moveAndFollowTab(skill, toScope, requestScope);
    if (requestScope.signal.aborted) return false;
    if (!result.ok) {
      toast.show({
        title: renderLocalizedMessage(msg({ message: "Couldn't move skill: {0}" }), {
          0: createElement(Fragment, null, result.error),
        }),
        tone: 'error',
        ...skillMoveRetainedCopyToast({
          outcome: result.outcome,
          name: skill.name,
          toScope,
        }),
      });
      return false;
    }
    const moved = renderLocalizedMessage(msg({ message: 'Moved {0} to {1}' }), {
      0: renderEntityName(skill.name),
      1: renderLocalizedMessage(skillScopeLabel[toScope]),
    });
    if (result.warnings === undefined) toast.show({ title: moved, tone: 'success' });
    else
      toast.show({
        title: moved,
        tone: 'warning',
        description: result.warnings.join(' '),
        lifetime: { kind: 'timed', ms: 30_000 },
      });
    return true;
  };
}
