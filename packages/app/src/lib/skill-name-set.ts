import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import {
  type DocumentView,
  docNavigationTarget,
  hashFromDocNavigationTarget,
} from '@/components/navigation-targets';
import {
  getBrainScopeGeneration,
  getBrainScopeSignal,
  registerBrainScopeReset,
} from '@/lib/brain-scope';
import { hashFromSkillPreview } from '@/lib/doc-hash';
import { subscribeToSkillsChanged } from '@/lib/documents-events';
import { skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import { listSkills } from '@/lib/skills-api';

interface SkillNameInfo {
  scope: SkillScope;
  path: string;
  description?: string;
  managed?: boolean;
  absolutePath?: string;
}
let merged: Map<string, SkillNameInfo> | null = null;
let byScope: Record<SkillScope, Map<string, SkillNameInfo>> | null = null;
let fetching = false;
let refreshPending = false;
let subscribed = false;

registerBrainScopeReset(() => {
  merged = null;
  byScope = null;
  fetching = false;
  refreshPending = false;
});

async function refresh(): Promise<void> {
  if (fetching) return;
  fetching = true;
  refreshPending = false;
  const generation = getBrainScopeGeneration();
  const signal = getBrainScopeSignal();
  try {
    const scoped: Record<SkillScope, Map<string, SkillNameInfo>> = {
      project: new Map(),
      global: new Map(),
    };
    const out = new Map<string, SkillNameInfo>();
    for (const scope of ['project', 'global'] as const) {
      const res = await listSkills(scope, signal);
      if (generation !== getBrainScopeGeneration()) return;
      if (!res.ok) continue;
      for (const sk of res.skills) {
        const info: SkillNameInfo = {
          scope: sk.scope,
          path: sk.path,
          ...(sk.description !== undefined && sk.description.trim() !== ''
            ? { description: sk.description }
            : {}),
          ...(sk.managed === true ? { managed: true } : {}),
          ...(sk.absolutePath !== undefined ? { absolutePath: sk.absolutePath } : {}),
        };
        scoped[scope].set(sk.name, info);
        if (!out.has(sk.name)) out.set(sk.name, info);
      }
    }
    merged = out;
    byScope = scoped;
  } catch {
  } finally {
    if (!signal.aborted) {
      fetching = false;
      if (refreshPending) void refresh();
    }
  }
}

function ensureSubscribed(): void {
  if (!subscribed) {
    subscribed = true;
    subscribeToSkillsChanged(() => {
      refreshPending = true;
      void refresh();
    });
  }
}

export function skillRefNavHashForHit(
  name: string,
  hit: SkillNameInfo,
  view: DocumentView,
): string | null {
  if (hit.managed === true && hit.absolutePath !== undefined) {
    const cut = Math.max(hit.absolutePath.lastIndexOf('/'), hit.absolutePath.lastIndexOf('\\'));
    return hashFromSkillPreview({
      flavor: 'builtin',
      source: cut > 0 ? hit.absolutePath.slice(0, cut) : hit.absolutePath,
      name,
      subtitle: '',
      level: hit.scope,
    });
  }
  return hashFromDocNavigationTarget(
    docNavigationTarget(skillEntryLiveDocName({ scope: hit.scope, name, path: hit.path }), view),
  );
}

export function getSkillNameSnapshot(): Map<string, SkillNameInfo> | null {
  ensureSubscribed();
  if (merged === null) void refresh();
  return merged;
}

export function getSkillNamesForScope(scope: SkillScope): Map<string, SkillNameInfo> | null {
  ensureSubscribed();
  if (byScope === null) {
    void refresh();
    return null;
  }
  return byScope[scope];
}
