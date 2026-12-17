import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AgentId,
  buildProbeSnapshot,
  CLOUD_SKILL_ROOTS,
  classifyMcpLauncherEntry,
  currentDesktopProduct,
  type EditorId,
  EMPTY_DETECTION_SNAPSHOT,
  type HostSnapshot,
  type ProbeAnswer,
  type ProbeResolver,
  type ProbeStrictness,
  parsePathId,
  retiredBuiltinSkillNames,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';
import { ownServerMatcherFor } from '../commands/acp-harness-probe.ts';
import {
  canonicalEntryFor,
  EDITOR_TARGETS,
  type EditorMcpTarget,
  entryCarriesDroppedManagedKey,
  entryLaunchesOk,
  isEntryUpToDate,
  isOwnManagedEntry,
  isReclaimableOwnEntry,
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
import {
  classifyDiscoverySkillCopy,
  matchesDiscoverySkillEdition,
} from './discovery-skill-index.ts';
import { isOwnPiManagedFileEntry } from './pi-extension.ts';
import { retiredSkillCopyState } from './retired-skill-copies.ts';

export interface CliProbeContext {
  readonly cwd: string;
  readonly home?: string;
  readonly cliCommandEvidence?: (agent: AgentId) => ProbeAnswer | Promise<ProbeAnswer>;
}

function retiredUserSkills(editor: EditorId, home: string, name: string) {
  const retiredNames = retiredBuiltinSkillNames(name);
  return skillRootsReadBy(editor, 'user').flatMap((root) =>
    retiredNames.flatMap((retired) => {
      const dir = join(cloudSkillRootDir('user', home, root), retired);
      const state = retiredSkillCopyState(dir);
      if (state === 'absent' || state === 'unreadable') return [];
      return [{ path: `${displayPath(dir, home)}/`, state }];
    }),
  );
}

function userSkillAnswer(editor: EditorId, home: string): ProbeAnswer {
  const product = currentDesktopProduct();
  const name = product.discoverySkillDirName;
  const copy = findCloudSkillCopy('user', editor, home, name);
  const dir = copy?.dir ?? cloudSkillDir('user', editor, home, name);
  if (dir === null) return null;
  const path = `${displayPath(dir, home)}/`;
  const retired = retiredUserSkills(editor, home, name);
  const loaded = retired.length === 0 ? {} : { alsoLoads: retired.map((copy) => copy.path) };
  if (copy !== null) {
    const found = classifyDiscoverySkillCopy(dir, product);
    const editedOwnCopy =
      found.kind === 'changed' &&
      found.writer?.discoverySkillDirName === product.discoverySkillDirName;
    if (!editedOwnCopy && !matchesDiscoverySkillEdition(found, product, 'read'))
      return { state: 'drifted', path, ...loaded };
    const sharedWith = cloudSkillCopyPeers('user', editor, home, name);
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
  if (ownership !== 'foreign' && retired.some((copy) => copy.state === 'ours')) {
    return { state: 'drifted', strictness: ['reclaim_permissive'], path, ...loaded };
  }
  return { state: ownership === 'foreign' ? 'foreign' : 'absent', path, ...loaded };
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
    case 'foreign':
      return { state: 'foreign', path };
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
      if (isReclaimableOwnEntry(entry)) return { state: 'drifted', strictness: [], path };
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
        ? userSkillAnswer(agent, home)
        : { state: 'structural-na' };
    }
    const editor = location.editor;
    switch (location.kind) {
      case 'editor-user-skill-root': {
        if (home === undefined || CLOUD_SKILL_ROOTS.user[editor] === null) return null;
        return isCloudUserSkillHostPresent(editor, home)
          ? userSkillAnswer(editor, home)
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
