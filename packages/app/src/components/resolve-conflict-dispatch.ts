import type {
  CloudFolderConflictShape,
  CloudFolderResolution,
  CloudFolderSafety,
  CloudFolderStagedChoice,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { stageRefusalCopy } from '@/lib/cloud-folder-review';
import {
  cloudFolderCommandFailureCopy,
  fetchCloudFolderConflict,
  getCloudFolderState,
  resolveCloudFolderDoc,
  stageCloudFolderConflictChoice,
  unstageCloudFolderConflictChoice,
} from '@/lib/cloud-folder-state';

export type ConflictResolveStrategy = 'mine' | 'theirs' | 'content' | 'delete' | 'both';

export interface ConflictSides {
  file: string;
  base: string;
  ours: string;
  theirs: string;
  kind: CloudFolderConflictShape;
  revision?: string;
  stagedChoice?: CloudFolderStagedChoice | null;
}

interface ConflictResolveInput {
  conflict: ConflictEntryWire;
  sides: ConflictSides;
  strategy: ConflictResolveStrategy;
  content?: string;
}

export interface ConflictSource {
  fetchSides(conflict: ConflictEntryWire): Promise<ConflictSides | null>;
  resolve(input: ConflictResolveInput): Promise<ResolveConflictResult>;
}

export type ResolveConflictResult =
  | { ok: true }
  | { ok: false; reason: 'stale' | 'held'; detail: string }
  | { ok: false; reason: 'no-conflict-tracked' | 'failed'; detail?: string };

export type StageConflictResult =
  | { ok: true; staged: CloudFolderStagedChoice; status: CloudFolderSafety }
  | {
      ok: false;
      reason: 'not-held' | 'changed' | 'no-conflict-tracked' | 'failed';
      detail: string;
    };

function cloudResolution(
  strategy: ConflictResolveStrategy,
  shape: CloudFolderConflictShape,
  content: string | undefined,
): Exclude<CloudFolderResolution, { readonly strategy: 'file' }> | null {
  switch (strategy) {
    case 'mine':
      return { strategy: 'mine' };
    case 'theirs':
      return { strategy: 'cloud' };
    case 'both':
      return { strategy: 'both' };
    case 'content':
      return content === undefined ? null : { strategy: 'content', content };
    case 'delete':
      return shape === 'modify-delete' ? { strategy: 'cloud' } : { strategy: 'mine' };
  }
}

function logCloudResolveRefusal(
  file: string,
  strategy: ConflictResolveStrategy,
  reason: string,
  detail: string | null,
): void {
  console.warn(
    JSON.stringify({ event: 'cloud-resolve-conflict-refused', file, strategy, reason, detail }),
  );
}

function cloudResolveRefusal(
  file: string,
  strategy: ConflictResolveStrategy,
  reason: string,
): ResolveConflictResult {
  logCloudResolveRefusal(file, strategy, reason, null);
  return { ok: false, reason: 'failed', detail: cloudFolderCommandFailureCopy('error') };
}

export const conflictSource: ConflictSource = {
  fetchSides: async (conflict) => {
    const brainUrl = getCloudBrain()?.projectUrl ?? null;
    const documentPath = conflict.documentPath;
    if (brainUrl === null || documentPath === null || documentPath.length === 0) return null;
    const content = await fetchCloudFolderConflict(brainUrl, documentPath);
    if (content === null) return null;
    return {
      file: content.relPath,
      base: content.base,
      ours: content.ours,
      theirs: content.theirs,
      kind: content.shape,
      revision: content.revision,
      stagedChoice: content.stagedChoice ?? null,
    };
  },
  resolve: async ({ conflict, sides, strategy, content }) => {
    const brainUrl = getCloudBrain()?.projectUrl ?? null;
    const documentPath = conflict.documentPath;
    if (brainUrl === null || documentPath === null || documentPath.length === 0) {
      return cloudResolveRefusal(sides.file, strategy, 'no-cloud-project');
    }
    const resolution = cloudResolution(strategy, sides.kind, content);
    if (resolution === null) return cloudResolveRefusal(sides.file, strategy, 'missing-content');
    const result = await resolveCloudFolderDoc(brainUrl, documentPath, resolution, sides.revision);
    if (result.ok) return { ok: true };
    logCloudResolveRefusal(sides.file, strategy, result.reason, result.message);
    const detail = cloudFolderCommandFailureCopy(result.reason, result.limitBytes);
    if (result.reason === 'not-stuck') return { ok: false, reason: 'no-conflict-tracked', detail };
    if (result.reason === 'stale') return { ok: false, reason: 'stale', detail };
    if (result.reason === 'held-stage-instead') return { ok: false, reason: 'held', detail };
    return { ok: false, reason: 'failed', detail };
  },
};

function cloudChoiceTarget(conflict: ConflictEntryWire) {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  const conflictId = conflict.documentPath;
  if (brainUrl === null || conflictId === null || conflictId.length === 0) return null;
  const safety = getCloudFolderState(brainUrl)?.safety ?? null;
  if (safety === null || safety.bindingId === null) return null;
  return {
    projectUrl: brainUrl,
    conflictId,
    bindingId: safety.bindingId,
    generation: safety.generation,
  };
}

const STAGE_UNAVAILABLE: StageConflictResult = {
  ok: false,
  reason: 'failed',
  detail: cloudFolderCommandFailureCopy('error'),
};

export async function stageCloudConflict({
  conflict,
  sides,
  strategy,
  content,
}: ConflictResolveInput): Promise<StageConflictResult> {
  const target = cloudChoiceTarget(conflict);
  const resolution = cloudResolution(strategy, sides.kind, content);
  if (target === null || resolution === null || sides.revision === undefined)
    return STAGE_UNAVAILABLE;
  const result = await stageCloudFolderConflictChoice(target.projectUrl, {
    bindingId: target.bindingId,
    generation: target.generation,
    conflictId: target.conflictId,
    conflictRevision: sides.revision,
    strategy: resolution.strategy,
    ...(resolution.strategy === 'content' ? { manualContent: resolution.content } : {}),
  });
  if (result.ok)
    return result.staged === null
      ? STAGE_UNAVAILABLE
      : { ok: true, staged: result.staged, status: result.status };
  logCloudResolveRefusal(sides.file, strategy, result.reason, result.message);
  const detail = stageRefusalCopy(result.reason);
  switch (result.reason) {
    case 'not-held':
      return { ok: false, reason: 'not-held', detail };
    case 'conflict-changed':
      return { ok: false, reason: 'changed', detail };
    case 'not-found':
      return { ok: false, reason: 'no-conflict-tracked', detail };
    default:
      return { ok: false, reason: 'failed', detail };
  }
}

export async function unstageCloudConflict(
  conflict: ConflictEntryWire,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const target = cloudChoiceTarget(conflict);
  if (target === null) return { ok: false, detail: cloudFolderCommandFailureCopy('error') };
  const result = await unstageCloudFolderConflictChoice(target.projectUrl, {
    bindingId: target.bindingId,
    generation: target.generation,
    conflictId: target.conflictId,
  });
  if (result.ok || result.reason === 'not-found') return { ok: true };
  return { ok: false, detail: stageRefusalCopy(result.reason) };
}
