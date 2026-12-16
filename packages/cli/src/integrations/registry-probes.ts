import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AgentId,
  buildProbeSnapshot,
  CLOUD_SKILL_ROOTS,
  classifyMcpLauncherEntry,
  type EditorId,
  EMPTY_DETECTION_SNAPSHOT,
  type HostSnapshot,
  type ProbeAnswer,
  type ProbeResolver,
  type ProbeStrictness,
  parsePathId,
  retiredBuiltinSkillNames,
  type SkillRootScope,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME, type BundleId } from '@inkeep/openknowledge-server/cli-support';
import { ownServerMatcherFor } from '../commands/acp-harness-probe.ts';
import {
  canonicalEntryFor,
  EDITOR_TARGETS,
  type EditorMcpTarget,
  entryCarriesDroppedManagedKey,
  entryLaunchesOk,
  isEntryUpToDate,
  isOwnManagedEntry,
  userMcpTarget,
  writerReplacesForeignEntry,
} from '../commands/editors.ts';
import { retiredMcpServerNames } from '../commands/mcp-config-key-move.ts';
import {
  isEditorTargetAvailable,
  writeWouldFabricateDetection,
} from '../commands/mcp-config-write.ts';
import { classifyExistingMcpEntry } from '../commands/mcp-entry-classification.ts';
import {
  cloudSkillCopyPeers,
  cloudSkillDir,
  cloudSkillFolderState,
  cloudSkillRootDir,
  findCloudSkillCopy,
  isCloudUserSkillHostPresent,
} from './cloud-skill-roots.ts';
import { isOwnPiManagedFileEntry } from './pi-extension.ts';
import { retiredSkillCopyState } from './retired-skill-copies.ts';

export interface CliProbeContext {
  readonly cwd: string;
  readonly home?: string;
  readonly cliCommandEvidence?: (agent: AgentId) => ProbeAnswer | Promise<ProbeAnswer>;
}

function retiredSkillsAlsoLoaded(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  name: string,
  home?: string,
): string[] {
  return skillRootsReadBy(editor, scope).flatMap((root) =>
    retiredBuiltinSkillNames(name).flatMap((retired) => {
      const dir = join(cloudSkillRootDir(scope, base, root), retired);
      const state = retiredSkillCopyState(dir);
      if (state === 'absent' || state === 'unreadable') return [];
      return [scope === 'project' ? `${root}/${retired}/` : `${displayPath(dir, home)}/`];
    }),
  );
}

function cloudSkillAnswer(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  bundle: BundleId,
  home?: string,
): ProbeAnswer {
  const name = BUNDLE_SKILL_NAME[bundle];
  const copy = findCloudSkillCopy(scope, editor, base, name);
  const dir = copy?.dir ?? cloudSkillDir(scope, editor, base, name);
  const root = copy?.root ?? CLOUD_SKILL_ROOTS[scope][editor];
  if (dir === null || root === null) return null;
  const path = scope === 'project' ? `${root}/${name}/` : `${displayPath(dir, home)}/`;
  const alsoLoads = retiredSkillsAlsoLoaded(scope, editor, base, name, home);
  const loaded = alsoLoads.length === 0 ? {} : { alsoLoads };
  if (copy !== null) {
    const sharedWith = cloudSkillCopyPeers(scope, editor, base, name);
    return {
      state: 'satisfied',
      strictness: ['reclaim_permissive'],
      path,
      ...(sharedWith.length === 0 ? {} : { sharedWith }),
      ...loaded,
    };
  }
  const ownership = cloudSkillFolderState(dir);
  if (ownership === 'unreadable') return null;
  if (ownership !== 'foreign' && holdsRetiredCopyOf(name, scope, editor, base)) {
    return { state: 'drifted', strictness: ['reclaim_permissive'], path, ...loaded };
  }
  return { state: ownership === 'foreign' ? 'foreign' : 'absent', path, ...loaded };
}

function holdsRetiredCopyOf(
  name: string,
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
): boolean {
  return skillRootsReadBy(editor, scope).some((root) =>
    retiredBuiltinSkillNames(name).some(
      (retired) =>
        retiredSkillCopyState(join(cloudSkillRootDir(scope, base, root), retired)) === 'ours',
    ),
  );
}

export function displayPath(absolute: string, home?: string): string {
  const base = (home ?? homedir()).replace(/[\\/]+$/, '');
  if (!base.includes('\\')) {
    return absolute.startsWith(`${base}/`) ? `~/${absolute.slice(base.length + 1)}` : absolute;
  }
  const slash = (p: string) => p.replace(/\\/g, '/');
  const slashedBase = slash(base);
  const slashedAbsolute = slash(absolute);
  return slashedAbsolute.startsWith(`${slashedBase}/`)
    ? `~/${slashedAbsolute.slice(slashedBase.length + 1)}`
    : absolute;
}

function userConfigWriterWouldRefuse(target: EditorMcpTarget, home: string | undefined): boolean {
  return (
    writeWouldFabricateDetection(target, '', home) && !isEditorTargetAvailable(target, '', home)
  );
}

function launcherKept(entry: unknown): boolean {
  const launcher = classifyMcpLauncherEntry(entry);
  return launcher.kind === 'recognized' && launcher.disposition === 'keep';
}

function strictnessPassedBy(editor: EditorId, entry: unknown): ProbeStrictness[] {
  const passed: ProbeStrictness[] = [];
  if (isEntryUpToDate(entry)) passed.push('reclaim_permissive');
  if (isOwnManagedEntry(entry)) passed.push('pre_approval_exact');
  if (ownServerMatcherFor(editor)(entry)) passed.push('injection_functional');
  return passed;
}

function retiredOwnEntryStrictness(
  editor: EditorId,
  target: EditorMcpTarget,
  cwd: string,
  home: string | undefined,
  override: string | undefined,
): ProbeStrictness[] | null {
  if (target.format === 'file') {
    if (override === undefined) return null;
    for (const name of retiredMcpServerNames()) {
      const found = classifyExistingMcpEntry(
        target,
        cwd,
        home,
        join(dirname(override), `${name}.ts`),
      );
      if (found.kind === 'present' && isOwnPiManagedFileEntry(found.entry)) {
        return strictnessPassedBy(editor, found.entry);
      }
    }
    return null;
  }
  for (const name of retiredMcpServerNames()) {
    const found = classifyExistingMcpEntry(target, cwd, home, override, name);
    if (found.kind === 'present' && entryLaunchesOk(found.entry)) {
      return strictnessPassedBy(editor, found.entry);
    }
  }
  return null;
}

function mcpEntryAnswer(
  editor: EditorId,
  declared: readonly ProbeStrictness[],
  cwd: string,
  home?: string,
  override?: string,
): ProbeAnswer {
  const target = override === undefined ? userMcpTarget(editor) : EDITOR_TARGETS[editor];
  let resolved: string | undefined;
  if (override === undefined) {
    try {
      resolved = target.configPath(cwd, home);
    } catch {
      return { state: 'structural-na' };
    }
  } else {
    resolved = override;
  }
  const path = override === undefined ? displayPath(resolved, home) : undefined;
  const classification = classifyExistingMcpEntry(target, cwd, home, override);
  switch (classification.kind) {
    case 'absent':
    case 'no-entry':
      {
        const retired = retiredOwnEntryStrictness(editor, target, cwd, home, override);
        if (retired !== null) return { state: 'drifted', strictness: retired, path };
      }
      if (override === undefined && userConfigWriterWouldRefuse(target, home)) {
        return { state: 'structural-na' };
      }
      return { state: 'absent', path };
    case 'decline':
      return { state: 'unprobed' };
    case 'present': {
      const { entry } = classification;
      const passed = strictnessPassedBy(editor, entry);
      const canonical = canonicalEntryFor(target, cwd);
      const outdatedChain =
        target.format !== 'file' && !passed.includes('reclaim_permissive') && !launcherKept(entry);
      const editedSinceWritten =
        passed.length > 0 &&
        (outdatedChain ||
          (canonical !== null && entryCarriesDroppedManagedKey(entry, canonical)) ||
          (declared.includes('pre_approval_exact') &&
            passed.includes('reclaim_permissive') &&
            !passed.includes('pre_approval_exact')));
      if (editedSinceWritten) return { state: 'drifted', strictness: passed, path };
      if (passed.length > 0) return { state: 'satisfied', strictness: passed, path };
      return writerReplacesForeignEntry(target)
        ? { state: 'foreign-replaceable', path }
        : { state: 'foreign', path };
    }
  }
}

export function createCliProbeResolver(ctx: CliProbeContext): ProbeResolver {
  const { cwd, home } = ctx;
  return (item) => {
    if (item.pathId === null) return null;
    const location = parsePathId(item.pathId);
    if (location === null) return null;
    if (location.kind === 'agent-cli-command')
      return ctx.cliCommandEvidence?.(location.agent) ?? null;
    if (location.kind === 'central-skill-store') {
      if (home === undefined) return null;
      const agent = item.agent as EditorId;
      return isCloudUserSkillHostPresent(agent, home)
        ? cloudSkillAnswer('user', agent, home, 'discovery', home)
        : { state: 'structural-na' };
    }
    const editor = location.editor;
    switch (location.kind) {
      case 'editor-user-skill-root': {
        if (home === undefined || CLOUD_SKILL_ROOTS.user[editor] === null) return null;
        return isCloudUserSkillHostPresent(editor, home)
          ? cloudSkillAnswer('user', editor, home, 'discovery', home)
          : { state: 'structural-na' };
      }
      case 'editor-project-skill-root':
        return null;
      case 'editor-user-config':
        return mcpEntryAnswer(editor, item.strictness, cwd, home);
      case 'editor-project-config': {
        const projectPath = EDITOR_TARGETS[editor].projectConfigPath?.(cwd);
        return projectPath === undefined
          ? null
          : mcpEntryAnswer(editor, item.strictness, cwd, home, projectPath);
      }
    }
  };
}

export async function collectCliHostSnapshot(ctx: CliProbeContext): Promise<HostSnapshot> {
  return {
    probes: await buildProbeSnapshot({
      env: 'desktop',
      resolve: createCliProbeResolver(ctx),
    }),
    detection: EMPTY_DETECTION_SNAPSHOT,
  };
}
